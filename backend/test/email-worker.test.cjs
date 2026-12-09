const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const mysql = require('mysql2/promise');
const { runWorker } = require('../src/email-worker');
const { createWorkerHealth } = require('../src/email-worker-health');
const { readOrigin } = require('../src/email-messages');
const { readVerificationKey, generateVerificationToken, digestVerificationToken,
  verificationJobKey, encryptVerificationToken } = require('../src/verification-token');

const origin = 'https://course-checker.example.invalid';
const accepted = { status: 'accepted' };
const fingerprint = email => createHash('sha256').update(email).digest('hex');

test('worker accepts exact origins and requires HTTPS in production', () => {
  assert.equal(readOrigin({ APP_ENV: 'production', APP_ORIGIN: origin }), origin);
  for (const APP_ORIGIN of ['http://example.invalid', `${origin}/`, `${origin}/path`, `${origin}#fragment`, 'ftp://example.invalid']) {
    assert.throws(() => readOrigin({ APP_ENV: 'production', APP_ORIGIN }), /APP_ORIGIN/);
  }
  assert.equal(readOrigin({ APP_ENV: 'development', APP_ORIGIN: 'http://localhost:8080' }), 'http://localhost:8080');
});

test('worker liveness follows loop progress while an independent SMTP probe is pending or fails', async () => {
  let now = 0;
  let probes = 0;
  const pending = Promise.withResolvers();
  const health = createWorkerHealth(true, { verify() { probes++; return pending.promise; } }, () => {}, () => now);
  assert.deepEqual(health.liveness(), { status: 'unavailable' });
  health.progress();
  health.poll();
  await delay(0);
  now = 60000;
  health.progress();
  health.poll();
  assert.equal(probes, 1);
  assert.deepEqual(health.liveness(), { status: 'live' });
  assert.deepEqual(health.snapshot(), { status: 'smtp_unavailable' });
  health.observeSend(accepted);
  pending.reject(new Error('SMTP verify timed out'));
  await delay(0);
  assert.deepEqual(health.snapshot(), { status: 'ready' }, 'a stale probe cannot overwrite a newer send');
  health.observeSend(null, { code: 'EMAIL_UNAVAILABLE' });
  assert.deepEqual(health.snapshot(), { status: 'smtp_unavailable' });
  assert.deepEqual(health.liveness(), { status: 'live' });
  now += 65001;
  assert.deepEqual(health.liveness(), { status: 'unavailable' });
  health.stop();
  health.progress();
  assert.deepEqual(health.liveness(), { status: 'stopping' });
});

async function until(check) {
  for (let iteration = 0; iteration < 500; iteration++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for the worker');
}

test('MariaDB worker eligibility, lifecycle, and terminal outcomes', {
  skip: !process.env.TEST_DB_PORT && 'Set TEST_DB_PORT to a disposable MariaDB server only', timeout: 35000,
}, async t => {
  const database = `email_worker_test_${randomBytes(6).toString('hex')}`;
  const config = { host: process.env.TEST_DB_HOST || '127.0.0.1', port: Number(process.env.TEST_DB_PORT),
    user: 'root', password: process.env.TEST_DB_PASSWORD || 'test-only-password' };
  const admin = await mysql.createConnection(config);
  const pool = mysql.createPool({ ...config, database, multipleStatements: true });
  let owned = false;
  t.after(async () => {
    try {
      await pool.end();
      if (owned) await admin.query(`DROP DATABASE ${database}`);
    } finally { await admin.end(); }
  });
  await admin.query(`CREATE DATABASE ${database}`);
  owned = true;
  const schema = await readFile(`${__dirname}/../../database/init/01-schema.sql`, 'utf8');
  await pool.query(schema.replace('USE njit_course_checker;', `USE ${database};`));

  const secret = randomBytes(32).toString('hex');
  const key = readVerificationKey({ EMAIL_ENABLED: 'true', EMAIL_TOKEN_ENCRYPTION_KEY: secret });
  const lockName = `njit:email-worker:${database}`;
  const logEntries = [];
  const deliveries = [];
  const recipient = 'subscriber@example.invalid';
  const pendingEmail = 'unverified@example.invalid';
  const title = 'Algorithms <script> & "logic"';
  const [course] = await pool.execute('INSERT INTO Courses (subject, course_number, title) VALUES (?, ?, ?)', ['CS', '100', title]);
  await pool.execute(`INSERT INTO Sections (id, subject, term, crn, section_number, capacity, enrolled, status, status_revision, course_id)
    VALUES (1, 'CS', '202710', '12345', '001', 30, 28, 'OPEN', 1, ?)`, [course.insertId]);
  await pool.execute(`INSERT INTO Users (id, username, email, password_hash, email_verified)
    VALUES (1, 'subscriber', ?, 'fixture', TRUE), (2, 'unverified', ?, 'fixture', FALSE)`, [recipient, pendingEmail]);
  await pool.query('INSERT INTO Watchlists (id, user_id, section_id, notifications_enabled) VALUES (1, 1, 1, TRUE), (2, 2, 1, TRUE)');

  const allJobs = async () => (await pool.query('SELECT * FROM EmailOutbox ORDER BY id'))[0];
  const getJob = async id => (await pool.execute(`SELECT *, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(6), available_at) AS wait_seconds
    FROM EmailOutbox WHERE id = ?`, [id]))[0][0];
  const enqueue = async (type, userId, payload, { dedupe = randomBytes(32), attempts = 0, available = -5, expires = 3600 } = {}) =>
    (await pool.execute(`INSERT INTO EmailOutbox (user_id, email_type, dedupe_key, payload, attempt_count, available_at, expires_at)
      VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP(6) + INTERVAL ? SECOND, UTC_TIMESTAMP(6) + INTERVAL ? SECOND)`,
    [userId, type, dedupe, JSON.stringify(payload), attempts, available, expires]))[0].insertId;
  const coursePayload = { watchlist_id: 1, section_id: 1, status_revision: '1', status: 'OPEN', recipient_email_sha256: fingerprint(recipient) };
  const enqueueCourse = (payload = {}, options, userId = 1) => enqueue('course_availability', userId, { ...coursePayload, ...payload }, options);
  const issue = async (expires = 3600, address = pendingEmail) => {
    const token = generateVerificationToken();
    const digest = digestVerificationToken(token);
    await pool.execute(`INSERT INTO EmailVerificationTokens (user_id, email, token_hash, issued_at, expires_at)
      VALUES (2, ?, ?, UTC_TIMESTAMP(6) - INTERVAL 1 HOUR, UTC_TIMESTAMP(6) + INTERVAL ? SECOND)
      ON DUPLICATE KEY UPDATE email = VALUES(email), token_hash = VALUES(token_hash), expires_at = VALUES(expires_at)`,
    [address, digest, expires]);
    const dedupe = verificationJobKey(digest);
    return { token, dedupe, payload: encryptVerificationToken(key, token, 2, dedupe) };
  };
  const mailer = { async send(message) { deliveries.push(message); return accepted; } };
  function start({ enabled = true, sender = mailer, databasePool = pool, sendIntervalMs = 0, health } = {}) {
    const controller = new AbortController();
    const work = runWorker(databasePool, { key, origin, lockName, enabled, mailer: sender, health }, {
      signal: controller.signal, pollMs: 10, sendIntervalMs, log: (event, fields) => logEntries.push({ event, ...fields }),
    });
    work.catch(() => {}); // The test explicitly awaits or asserts the result.
    return { work, stop: () => controller.abort() };
  }
  async function runUntil(check, options) {
    const { work, stop } = start(options);
    try { await Promise.race([until(check), work.then(() => assert.fail('Worker exited early'))]); }
    finally { stop(); await work; }
  }
  async function assertTerminal(id, status, code, attempts = 0) {
    const job = await getJob(id);
    assert.equal(job.status, status);
    assert.equal(job.last_error_code, code);
    assert.equal(job.attempt_count, attempts);
    assert.equal(job.payload, null);
    assert.ok(job.finished_at);
  }

  let verificationToken;
  await t.test('oldest due jobs send sequentially with pacing, fragment links, and escaped course content', async () => {
    const { token, dedupe, payload } = await issue();
    verificationToken = token;
    const verification = await enqueue('verification', 2, payload, { dedupe, available: -30 });
    const courseJob = await enqueueCourse();
    const sendTimes = [];
    const sender = { async send(message) {
      sendTimes.push(performance.now());
      return mailer.send(message);
    } };
    const sendIntervalMs = 100;
    await runUntil(async () => (await getJob(courseJob)).status === 'accepted', { sender, sendIntervalMs });
    assert.equal(sendTimes.length, 2);
    assert.ok(sendTimes[1] - sendTimes[0] >= sendIntervalMs);
    await assertTerminal(verification, 'accepted', null, 1);
    await assertTerminal(courseJob, 'accepted', null, 1);
    const [verify, courseEmail] = deliveries;
    assert.equal(verify.to, pendingEmail);
    const link = `${origin}/verify-email#token=${token}`;
    assert.ok(verify.text.split('\n').includes(link));
    assert.equal(verify.html.split(`href="${link}"`).length - 1, 2, 'CTA and fallback must use the exact fragment URL');
    assert.equal(courseEmail.to, recipient);
    assert.match(courseEmail.text, /At last check\nCapacity: 30\nEnrolled: 28\nAvailable: 2/);
    assert.match(courseEmail.html, /Algorithms &lt;script&gt; &amp; &quot;logic&quot;/);
    assert.doesNotMatch(courseEmail.html, /<script>/);
    assert.match(courseEmail.html, /href="https:\/\/course-checker\.example\.invalid\/dashboard"/);
  });

  await t.test('expired and superseded verification issuances and an incorrect encrypted token cannot send', async () => {
    let issuance = await issue(-5);
    const expired = await enqueue('verification', 2, issuance.payload, { dedupe: issuance.dedupe });
    await runUntil(async () => (await getJob(expired)).status !== 'pending');
    await assertTerminal(expired, 'cancelled', 'VERIFICATION_INELIGIBLE');
    issuance = await issue();
    const superseded = await enqueue('verification', 2, issuance.payload, { dedupe: issuance.dedupe });
    const current = await issue();
    const invalid = await enqueue('verification', 2, encryptVerificationToken(key, issuance.token, 2, current.dedupe),
      { dedupe: current.dedupe });
    await runUntil(async () => (await getJob(invalid)).status !== 'pending');
    await assertTerminal(superseded, 'cancelled', 'VERIFICATION_INELIGIBLE');
    await assertTerminal(invalid, 'failed', 'INVALID_PAYLOAD');
    const changed = await issue(3600, 'old@example.invalid');
    const mismatch = await enqueue('verification', 2, changed.payload, { dedupe: changed.dedupe });
    await runUntil(async () => (await getJob(mismatch)).status !== 'pending');
    await assertTerminal(mismatch, 'cancelled', 'VERIFICATION_INELIGIBLE');
    assert.equal(deliveries.length, 2);
  });

  await t.test('stale and ineligible course jobs cancel without attempts', async () => {
    const cases = [
      [{ status_revision: '2' }], [{ status: 'CLOSED' }], [{ watchlist_id: 99 }],
      [{ watchlist_id: 2, recipient_email_sha256: fingerprint(pendingEmail) }, 2],
      [{ recipient_email_sha256: fingerprint('old@example.invalid') }],
    ];
    async function check(ids) {
      await runUntil(async () => (await getJob(ids.at(-1))).status !== 'pending');
      for (const id of ids) await assertTerminal(id, 'cancelled', 'COURSE_NOTIFICATION_INELIGIBLE');
    }
    const ids = [];
    for (const [payload, userId] of cases) ids.push(await enqueueCourse(payload, undefined, userId));
    await check(ids);
    for (const [disconnect, restore] of [
      ['UPDATE Watchlists SET notifications_enabled = FALSE WHERE id = 1', 'UPDATE Watchlists SET notifications_enabled = TRUE WHERE id = 1'],
      ['UPDATE Sections SET is_active = FALSE WHERE id = 1', 'UPDATE Sections SET is_active = TRUE WHERE id = 1'],
      ['DELETE FROM Watchlists WHERE id = 1', 'INSERT INTO Watchlists (id, user_id, section_id, notifications_enabled) VALUES (1, 1, 1, TRUE)'],
    ]) {
      const id = await enqueueCourse();
      await pool.query(disconnect);
      await check([id]);
      await pool.query(restore);
    }
    assert.equal(deliveries.length, 2);
  });

  await t.test('retry times survive restart, permanent failures scrub, and no fourth attempt is sent', async () => {
    const transient = await enqueueCourse();
    const transientSmtp = { async send() { throw Object.assign(new Error('raw SMTP details for subscriber@example.invalid'),
      { code: 'EMAIL_TEMPORARY_FAILURE', retryable: true }); } };
    await runUntil(async () => (await getJob(transient)).last_error_code === 'EMAIL_TEMPORARY_FAILURE', { sender: transientSmtp });
    const reserved = await getJob(transient);
    assert.equal(reserved.status, 'pending');
    assert.equal(reserved.attempt_count, 1);
    assert.ok(Number(reserved.wait_seconds) >= 297 && Number(reserved.wait_seconds) <= 300);

    const permanent = await enqueueCourse();
    const exhausted = await enqueueCourse({}, { attempts: 3 });
    let sends = 0;
    await runUntil(async () => (await getJob(exhausted)).status === 'failed', { sender: { async send() {
      sends++;
      throw Object.assign(new Error('provider rejected private data'), { code: 'EMAIL_REJECTED', retryable: false });
    } } });
    assert.equal(sends, 1);
    await assertTerminal(permanent, 'failed', 'EMAIL_REJECTED', 1);
    await assertTerminal(exhausted, 'failed', 'ATTEMPTS_EXHAUSTED', 3);
    assert.equal((await getJob(transient)).attempt_count, 1);

    await pool.execute('UPDATE EmailOutbox SET available_at = UTC_TIMESTAMP(6) WHERE id = ?', [transient]);
    await runUntil(async () => (await getJob(transient)).attempt_count === 2, { sender: transientSmtp });
    await pool.execute('UPDATE EmailOutbox SET available_at = UTC_TIMESTAMP(6) WHERE id = ?', [transient]);
    await runUntil(async () => (await getJob(transient)).status === 'failed', { sender: transientSmtp });
    await assertTerminal(transient, 'failed', 'EMAIL_TEMPORARY_FAILURE', 3);

    const unknown = await enqueueCourse();
    await runUntil(async () => (await getJob(unknown)).status === 'failed', { sender: { async send() {
      throw Object.assign(new Error('private payload'), { code: 'subscriber@example.invalid', retryable: true });
    } } });
    await assertTerminal(unknown, 'failed', 'EMAIL_SEND_FAILED', 1);
  });

  await t.test('retry is capped at expiry and disabled workers only clean up', async () => {
    const nearExpiry = await enqueueCourse({}, { expires: 90 });
    await runUntil(async () => (await getJob(nearExpiry)).last_error_code === 'EMAIL_TEMPORARY_FAILURE', { sender: { async send() {
      throw Object.assign(new Error('temporary'), { code: 'EMAIL_TEMPORARY_FAILURE', retryable: true });
    } } });
    const [[deadline]] = await pool.execute('SELECT available_at = expires_at AS capped FROM EmailOutbox WHERE id = ?', [nearExpiry]);
    assert.equal(deadline.capped, 1);
    const expired = await enqueueCourse({}, { available: -120, expires: -60 });
    const due = await enqueueCourse();
    const terminal = (await allJobs()).find(job => job.status === 'accepted');
    await pool.execute('UPDATE EmailOutbox SET finished_at = UTC_TIMESTAMP(6) - INTERVAL 15 DAY WHERE id = ?', [terminal.id]);
    await issue(-5);
    await runUntil(async () => !(await getJob(terminal.id)), { enabled: false, sender: { async send() { assert.fail('Disabled worker sent email'); } } });
    await assertTerminal(expired, 'cancelled', 'EXPIRED');
    assert.equal((await pool.query('SELECT COUNT(*) AS count FROM EmailVerificationTokens'))[0][0].count, 0);
    assert.equal((await getJob(due)).attempt_count, 0);
    assert.equal((await getJob(due)).status, 'pending');
    await pool.execute('DELETE FROM EmailOutbox WHERE id IN (?, ?)', [due, nearExpiry]);
  });

  await t.test('a second worker stops and graceful shutdown finishes an in-flight result without overwriting cancellation', async () => {
    const first = await enqueueCourse();
    const second = await enqueueCourse();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let progress = 0;
    let stopped = false;
    const health = { progress() { progress++; }, poll() {}, observeSend() {}, stop() { stopped = true; } };
    const owner = start({ health, sender: { async send() { entered.resolve(); return release.promise; } } });
    try {
      await Promise.race([entered.promise, owner.work.then(() => assert.fail('Worker exited before sending'))]);
      const beforeSmtp = progress;
      await until(() => progress > beforeSmtp);
      assert.equal((await getJob(first)).attempt_count, 1);
      await start({ sender: { async send() { assert.fail('A second worker sent email'); } } }).work;
      assert.ok(logEntries.some(entry => entry.event === 'email_worker_lock_busy'));
      await pool.execute(`UPDATE EmailOutbox SET status = 'cancelled', payload = NULL,
        finished_at = UTC_TIMESTAMP(6), last_error_code = 'notifications_disabled' WHERE id = ?`, [first]);
    } finally { owner.stop(); release.resolve(accepted); await owner.work; }
    assert.ok(stopped);
    await assertTerminal(first, 'cancelled', 'notifications_disabled', 1);
    assert.equal((await getJob(second)).attempt_count, 0);
    await runUntil(async () => (await getJob(second)).status === 'accepted');
  });

  await t.test('connection loss stops the worker during an attempt and leaves recovery state intact', async () => {
    const id = await enqueueCourse();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const health = createWorkerHealth(false, {}, () => {});
    const owner = start({ health, sender: { async send() { entered.resolve(); return release.promise; } } });
    try {
      await Promise.race([entered.promise, owner.work.then(() => assert.fail('Worker exited before sending'))]);
      const [[holder]] = await pool.execute('SELECT IS_USED_LOCK(?) AS id', [lockName]);
      assert.ok(Number.isInteger(holder.id));
      await admin.query(`KILL CONNECTION ${holder.id}`);
      await until(() => health.liveness().status === 'stopping');
    } finally { release.resolve(accepted); }
    await assert.rejects(owner.work);
    assert.equal((await getJob(id)).status, 'pending');
    assert.equal((await getJob(id)).attempt_count, 1);
    await pool.execute('UPDATE EmailOutbox SET available_at = UTC_TIMESTAMP(6) WHERE id = ?', [id]);
    await runUntil(async () => (await getJob(id)).status === 'accepted');
    await assertTerminal(id, 'accepted', null, 2);
  });

  await t.test('the final snapshot cancels course jobs made ineligible after reservation', async () => {
    const scenarios = [
      ['UPDATE Watchlists SET notifications_enabled = FALSE WHERE id = 1',
        'UPDATE Watchlists SET notifications_enabled = TRUE WHERE id = 1'],
      ['DELETE FROM Watchlists WHERE id = 1',
        'INSERT INTO Watchlists (id, user_id, section_id, notifications_enabled) VALUES (1, 1, 1, TRUE)'],
      ['UPDATE Sections SET status_revision = 2 WHERE id = 1', 'UPDATE Sections SET status_revision = 1 WHERE id = 1'],
      ["UPDATE Users SET email = 'changed@example.invalid' WHERE id = 1", 'UPDATE Users SET email = ? WHERE id = 1'],
    ];
    for (const [change, restore] of scenarios) {
      const id = await enqueueCourse();
      const databasePool = { async getConnection() {
        const connection = await pool.getConnection();
        const execute = connection.execute.bind(connection);
        connection.execute = async (query, params) => {
          const result = await execute(query, params);
          if (query.sql.includes('AS sendable')) {
            assert.equal(result[0][0].sendable, 1);
            await pool.execute(change);
          }
          return result;
        };
        return connection;
      } };
      let sent = false;
      try {
        await runUntil(async () => (await getJob(id)).status !== 'pending',
          { databasePool, sender: { async send() { sent = true; return accepted; } } });
        await assertTerminal(id, 'cancelled', 'COURSE_NOTIFICATION_INELIGIBLE', 1);
        assert.equal(sent, false, change);
      } finally { await pool.execute(restore, restore.includes('?') ? [recipient] : []); }
    }
  });

  await t.test('a missing advisory lock aborts immediately before SMTP', async () => {
    const id = await enqueueCourse();
    const databasePool = { async getConnection() {
      const connection = await pool.getConnection();
      const execute = connection.execute.bind(connection);
      connection.execute = async (query, params) => {
        if (query.sql.includes('AS sendable')) await execute('SELECT RELEASE_LOCK(?)', [lockName]);
        return execute(query, params);
      };
      return connection;
    } };
    await assert.rejects(start({ databasePool, sender: { async send() { assert.fail('Worker sent without the lock'); } } }).work,
      /database lock lost/);
    assert.equal((await getJob(id)).status, 'pending');
    assert.equal((await getJob(id)).attempt_count, 1);
  });

  await t.test('deletion before the final send check drops the job without starting SMTP', async () => {
    const id = await enqueueCourse();
    let checked = false;
    const databasePool = { async getConnection() {
      const connection = await pool.getConnection();
      const execute = connection.execute.bind(connection);
      connection.execute = async (query, params) => {
        const checkingSend = query.sql.includes('AS sendable');
        if (checkingSend) await pool.execute('DELETE FROM Users WHERE id = 1');
        const result = await execute(query, params);
        if (checkingSend) checked = true;
        return result;
      };
      return connection;
    } };
    await runUntil(() => checked, { databasePool, sender: { async send() { assert.fail('A deleted job reached SMTP'); } } });
    assert.equal(await getJob(id), undefined);
  });

  await t.test('an SMTP attempt already in progress cannot recreate or retry a deleted job', async () => {
    await pool.execute("INSERT INTO Users (id, username, email, password_hash, email_verified) VALUES (3, 'new_subscriber', ?, 'fixture', TRUE)", [recipient]);
    await pool.query('INSERT INTO Watchlists (id, user_id, section_id, notifications_enabled) VALUES (3, 3, 1, TRUE)');
    const id = await enqueueCourse({ watchlist_id: 3 }, {}, 3);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const owner = start({ sender: { async send() { entered.resolve(); return release.promise; } } });
    try {
      await Promise.race([entered.promise, owner.work.then(() => assert.fail('Worker exited before sending'))]);
      assert.equal((await getJob(id)).attempt_count, 1);
      await pool.execute('DELETE FROM Users WHERE id = 3');
      assert.equal(await getJob(id), undefined);
    } finally {
      owner.stop();
      release.reject(Object.assign(new Error('Test SMTP timeout'), { code: 'EMAIL_TEMPORARY_FAILURE', retryable: true }));
      await owner.work;
    }
    assert.equal(await getJob(id), undefined);
    assert.ok(!logEntries.some(entry => entry.event === 'email_job_retry' && entry.job_id === String(id)));
  });

  const logs = JSON.stringify(logEntries);
  assert.ok([secret, pendingEmail, recipient, verificationToken, '#token=', '<script>', 'raw SMTP', 'private payload']
    .every(value => !logs.includes(value)), 'worker logs must not expose message or configuration data');
  assert.ok(logEntries.some(entry => entry.event === 'email_worker_database_error'));
});
