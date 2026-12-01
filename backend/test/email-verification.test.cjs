const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { test } = require('node:test');
const express = require('express');
const mysql = require('mysql2/promise');
const createAuth = require('../src/auth');
const createCourses = require('../src/courses');
const createWatchlist = require('../src/watchlist');
const {
  readVerificationKey, digestVerificationToken, verificationJobKey, decryptVerificationToken,
} = require('../src/verification-token');

const origin = 'http://localhost:8080';
const password = 'disposable test password only';
const forUser = id => ({ 'X-Expected-User-Id': String(id) });

async function startAuth(t, pool) {
  const auth = await createAuth(pool);
  t.after(() => auth.close());
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/auth', auth.router);
  app.use('/api/courses', createCourses(pool, auth));
  app.use('/api/watchlist', createWatchlist(pool, auth));
  app.use((error, req, res, next) => res.status(503).json({ error: 'Test database failure' }));
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  return (path, cookie = '', body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}${path.startsWith('/') ? path : `/api/auth/${path}`}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Cookie: cookie, ...(body !== undefined && {
      Origin: origin, 'X-Requested-With': 'NJIT-Course-Checker', 'Content-Type': 'application/json',
    }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}

function registration(username) {
  return { username, email: `${username}@example.invalid`, password };
}

async function login(request, username, { verified = false, required = true } = {}) {
  const response = await request('login', '', { identifier: username, password });
  assert.equal(response.status, 200);
  const { user } = await response.json();
  assert.equal(user.email_verified, verified);
  assert.equal(user.email_verification_required, required);
  return response.headers.get('set-cookie').split(';')[0];
}

test('MariaDB verification transactions, auth behavior, and concurrent issuance', {
  skip: !process.env.TEST_DB_PORT && 'Set TEST_DB_PORT to a disposable MariaDB server only', timeout: 30000,
}, async t => {
  const database = `verification_test_${randomBytes(6).toString('hex')}`;
  const settings = { host: process.env.TEST_DB_HOST || '127.0.0.1', port: Number(process.env.TEST_DB_PORT),
    user: 'root', password: process.env.TEST_DB_PASSWORD || 'test-only-password' };
  const admin = await mysql.createConnection(settings);
  const pool = mysql.createPool({ ...settings, database, multipleStatements: true });
  let owned = false;
  t.after(async () => {
    try {
      await pool.end();
      if (owned) await admin.query(`DROP DATABASE ${database}`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE DATABASE ${database}`);
  owned = true;
  const schema = await readFile(`${__dirname}/../../database/init/01-schema.sql`, 'utf8');
  await pool.query(schema.replace('USE njit_course_checker;', `USE ${database};`));

  const env = process.env;
  process.env = { ...env, APP_ENV: 'development', APP_ORIGIN: origin,
    SESSION_SECRET: 'disposable-verification-session-secret', EMAIL_ENABLED: 'false', SEARCH_TERMS: '["202710"]' };
  t.after(() => { process.env = env; });
  for (const name of ['EMAIL_FROM', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_TLS_MODE', 'SMTP_USER', 'SMTP_PASSWORD']) {
    delete process.env[name];
  }

  const user = async username => (await pool.execute('SELECT * FROM Users WHERE username = ?', [username]))[0][0];
  const outbox = async userId => (await pool.execute(`SELECT email_type, dedupe_key, CAST(payload AS CHAR) AS payload,
    status, finished_at FROM EmailOutbox WHERE user_id = ? ORDER BY id`, [userId]))[0];
  const issuance = async userId => (await pool.execute(`SELECT t.*,
      TIMESTAMPDIFF(MICROSECOND, t.issued_at, t.expires_at) AS lifetime,
      t.issued_at = j.available_at AND t.expires_at = j.expires_at AS same_schedule
    FROM EmailVerificationTokens t LEFT JOIN EmailOutbox j
      ON t.user_id = j.user_id AND j.email_type = 'verification' AND j.status = 'pending' WHERE t.user_id = ?`, [userId]))[0][0];

  let legacyUser;
  await t.test('disabled registration and login work without scheduling an issuance', async t => {
    delete process.env.EMAIL_TOKEN_ENCRYPTION_KEY;
    const request = await startAuth(t, pool);
    const invalid = await request('register', '', { ...registration('invalid_email'), email: 'legacy..alias@example.invalid' });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).fields.email, /Enter a single email address/);
    assert.equal(await user('invalid_email'), undefined);
    const registered = await request('register', '', registration('legacy'));
    assert.equal(registered.status, 201);
    assert.equal((await registered.json()).verification_email_queued, false);
    legacyUser = await user('legacy');
    assert.equal(legacyUser.email_verified, 0);
    assert.equal(await issuance(legacyUser.id), undefined);
    assert.deepEqual(await outbox(legacyUser.id), []);
    const cookie = await login(request, 'legacy', { required: false });
    const me = (await (await request('me', cookie)).json()).user;
    assert.equal(me.email_verified, false);
    assert.equal(me.email_verification_required, false);
    assert.equal((await request('/api/courses?term=202710&subject=CS', cookie)).status, 200);
    assert.equal((await request('/api/watchlist', cookie)).status, 200);
    assert.equal((await request('verify-email', cookie, {})).status, 503);
    assert.equal((await request('resend-verification', cookie, {})).status, 503);
    assert.equal((await request('change-email', cookie, { email: 'replacement@example.invalid' }, forUser(legacyUser.id))).status, 503);
  });

  process.env.EMAIL_ENABLED = 'true';
  process.env.EMAIL_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  const key = readVerificationKey();
  const activeToken = async userId => {
    const jobs = (await outbox(userId)).filter(job => job.email_type === 'verification' && job.status === 'pending');
    assert.equal(jobs.length, 1);
    const [job] = jobs;
    const token = decryptVerificationToken(key, JSON.parse(job.payload), userId, job.dedupe_key);
    const record = await issuance(userId);
    assert.deepEqual(record.token_hash, digestVerificationToken(token));
    assert.deepEqual(job.dedupe_key, verificationJobKey(record.token_hash));
    assert.ok(!job.payload.includes(token), 'outbox must not contain the original token');
    assert.equal(Number(record.lifetime), 3600000000);
    assert.equal(record.same_schedule, 1);
    return token;
  };

  let lockGate;
  const appPool = {
    query: (...args) => pool.query(...args),
    execute: (...args) => pool.execute(...args),
    async getConnection() {
      const connection = await pool.getConnection();
      return {
        beginTransaction: () => connection.beginTransaction(),
        commit: () => connection.commit(), rollback: () => connection.rollback(),
        release: () => connection.release(), destroy: () => connection.destroy(),
        async execute(sql, params) {
          const gate = sql.startsWith('SELECT email, email_verified FROM Users') ? lockGate : undefined;
          if (!gate) return connection.execute(sql, params);
          if (gate.started) {
            const pending = connection.execute(sql, params);
            gate.secondEntered.resolve();
            return pending;
          }
          gate.started = true;
          const result = await connection.execute(sql, params);
          gate.firstLocked.resolve();
          await gate.release.promise;
          return result;
        },
      };
    },
  };
  async function overlap(first, second) {
    const gate = { firstLocked: Promise.withResolvers(), secondEntered: Promise.withResolvers(), release: Promise.withResolvers() };
    lockGate = gate;
    let pair;
    try {
      const firstResponse = first();
      await Promise.race([gate.firstLocked.promise, firstResponse.then(() => assert.fail('first request must lock the user row'))]);
      const secondResponse = second();
      pair = Promise.all([firstResponse, secondResponse]);
      await Promise.race([gate.secondEntered.promise, secondResponse.then(() => assert.fail('second request must attempt the lock'))]);
    } finally {
      lockGate = undefined;
      gate.release.resolve();
    }
    return (await pair).map(response => response.status);
  }

  const request = await startAuth(t, appPool);
  const restricted = { error: 'Email verification required', code: 'EMAIL_VERIFICATION_REQUIRED' };
  let primary, other, primaryCookie, initialToken, otherToken, secondToken, lastToken;
  const verify = token => request('verify-email', primaryCookie, { token }, forUser(primary.id));
  const resend = () => request('resend-verification', primaryCookie, {}, forUser(primary.id));
  const makeEligible = () => pool.execute(`UPDATE EmailVerificationTokens
    SET issued_at = UTC_TIMESTAMP(6) - INTERVAL 61 SECOND WHERE user_id = ?`, [primary.id]);
  async function withDatabaseFailure(operation, table, callback, errorNumber = 1644) {
    await pool.query(`CREATE TRIGGER reject_verification_write BEFORE ${operation} ON ${table} FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MYSQL_ERRNO = ${errorNumber}, MESSAGE_TEXT = 'Injected test failure'`);
    try {
      await callback();
    } finally {
      await pool.query('DROP TRIGGER reject_verification_write');
    }
  }

  await t.test('registration rejects unsupported mailboxes before any user, token or outbox write', async () => {
    const addresses = [
      'student..alias@example.invalid', 'student@example..invalid', 'student@-example.invalid',
      'student@example_invalid.net', '"student"@example.invalid', 'student@localhost',
      'stüdent@example.invalid', 'student@example.invalid\r\n', 'student@example.invalid,other@example.invalid',
      `${'a'.repeat(65)}@example.invalid`,
      `a@${'b'.repeat(64)}.example`,
      `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`,
    ];
    for (const [index, email] of addresses.entries()) {
      const result = await request('register', '', { ...registration('invalid_email'), email },
        { 'X-Forwarded-For': `192.0.2.${100 + index}` });
      assert.equal(result.status, 400, email);
      assert.match((await result.json()).fields.email, /Enter a single email address/);
    }
    assert.equal(await user('invalid_email'), undefined);
    for (const table of ['EmailVerificationTokens', 'EmailOutbox']) {
      assert.equal(Number((await pool.query(`SELECT COUNT(*) AS total FROM ${table}`))[0][0].total), 0);
    }
  });

  await t.test('enabled registration queues one encrypted job and preserves duplicate and session behavior', async () => {
    const registered = await request('register', '', { ...registration('primary'), email: '  PRIMARY@example.invalid  ' });
    assert.equal(registered.status, 201);
    assert.deepEqual(await registered.json(), {
      message: 'Account created. Please log in.',
      verification_email_queued: true,
    });
    assert.equal(registered.headers.get('set-cookie'), null);
    assert.equal((await request('register', '', registration('primary'))).status, 409);
    assert.equal((await request('register', '', { ...registration('duplicate_email'), email: ' PRIMARY@example.invalid ' },
      { 'X-Forwarded-For': '192.0.2.120' })).status, 409);
    assert.equal(await user('duplicate_email'), undefined);
    assert.equal((await request('register', '', registration('other'))).status, 201);
    primary = await user('primary');
    other = await user('other');
    assert.equal(primary.email_verified, 0);
    assert.equal(primary.email, 'primary@example.invalid');
    assert.equal((await issuance(primary.id)).email, primary.email);
    initialToken = await activeToken(primary.id);
    otherToken = await activeToken(other.id);
    assert.equal((await outbox(primary.id)).length, 1);
    primaryCookie = await login(request, 'primary');
  });

  await t.test('email-enabled unverified sessions can read auth status but cannot read or mutate protected application data', async () => {
    const me = await request('me', primaryCookie);
    assert.equal(me.status, 200);
    const { user } = await me.json();
    assert.equal(user.email_verified, false);
    assert.equal(user.email_verification_required, true);
    assert.equal((await request('/api/courses/options')).status, 401);
    for (const [path, body] of [
      ['/api/courses?term=202710&subject=CS'], ['/api/courses/options'],
      ['/api/watchlist'], ['/api/watchlist', { section_id: 1 }],
    ]) {
      const response = await request(path, primaryCookie, body);
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), restricted);
    }
  });

  await t.test('failures inserting the token or job roll back registration', async () => {
    for (const [table, name, errorNumber] of [['EmailVerificationTokens', 'fail_token', 1644], ['EmailOutbox', 'fail_job', 1062]]) {
      await withDatabaseFailure('INSERT', table, async () => {
        assert.equal((await request('register', '', registration(name))).status, 503);
        assert.equal(await user(name), undefined);
      }, errorNumber);
    }
    for (const table of ['Users', 'EmailVerificationTokens', 'EmailOutbox']) {
      assert.equal(Number((await pool.query(`SELECT COUNT(*) AS total FROM ${table}`))[0][0].total), table === 'Users' ? 3 : 2);
    }
  });

  await t.test('auth, CSRF, and token validation reject requests without changing the issuance', async () => {
    for (const path of ['verify-email', 'resend-verification']) {
      assert.equal((await request(path)).status, 404);
      assert.equal((await request(path, '', {}, { 'X-Forwarded-For': '192.0.2.10' })).status, 401);
      assert.equal((await request(path, primaryCookie, {}, { Origin: 'https://example.invalid' })).status, 403);
      assert.equal((await request(path, primaryCookie, {}, { 'X-Requested-With': '' })).status, 403);
      assert.equal((await request(path, primaryCookie, {}, { 'Content-Type': 'text/plain' })).status, 415);
      for (const headers of [{}, forUser(other.id)]) {
        const response = await request(path, primaryCookie, { token: initialToken },
          { 'X-Forwarded-For': '192.0.2.13', ...headers });
        assert.equal(response.status, 409);
        assert.equal((await response.json()).code, 'ACCOUNT_CHANGED');
      }
    }
    const invalid = { error: 'Invalid or expired verification token' };
    for (const token of [null, initialToken + '=', randomBytes(32).toString('base64url'), otherToken]) {
      const response = await verify(token);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), invalid);
    }
    await pool.execute('UPDATE Users SET email = ? WHERE id = ?', ['new@example.invalid', primary.id]);
    assert.equal((await verify(initialToken)).status, 400);
    await pool.execute('UPDATE Users SET email = ? WHERE id = ?', [primary.email, primary.id]);
    const limited = await resend();
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1 && Number(limited.headers.get('retry-after')) <= 60);
    assert.ok(await activeToken(primary.id) === initialToken);
    await pool.execute(`UPDATE EmailVerificationTokens SET issued_at = UTC_TIMESTAMP(6) - INTERVAL 2 HOUR,
      expires_at = UTC_TIMESTAMP(6) - INTERVAL 1 HOUR WHERE user_id = ?`, [primary.id]);
    assert.equal((await verify(initialToken)).status, 400);
    assert.equal((await user('primary')).email_verified, 0);
  });

  await t.test('concurrent resends create one issuance and scrub the superseded job', async () => {
    assert.deepEqual(await overlap(resend, resend), [202, 429]);
    secondToken = await activeToken(primary.id);
    assert.ok(secondToken !== initialToken);
    assert.equal((await verify(initialToken)).status, 400);
    const jobs = await outbox(primary.id);
    assert.deepEqual(jobs.map(job => job.status), ['cancelled', 'pending']);
    assert.equal(jobs[0].payload, null);
    assert.ok(jobs[0].finished_at);
  });

  await t.test('failures scrubbing or replacing a job preserve the previous issuance', async () => {
    await withDatabaseFailure('UPDATE', 'EmailOutbox', async () => {
      assert.equal((await verify(secondToken)).status, 503);
      assert.equal((await user('primary')).email_verified, 0);
      assert.ok(await activeToken(primary.id) === secondToken);
    });
    await makeEligible();
    await withDatabaseFailure('INSERT', 'EmailOutbox', async () => {
      assert.equal((await resend()).status, 503);
      assert.deepEqual((await issuance(primary.id)).token_hash, digestVerificationToken(secondToken));
      assert.deepEqual((await outbox(primary.id)).map(job => job.status), ['cancelled', 'pending']);
      assert.ok((await outbox(primary.id))[1].payload);
    });
  });

  await t.test('a resend holding the user lock supersedes a concurrent verification', async () => {
    assert.deepEqual(await overlap(resend, () => verify(secondToken)), [202, 400]);
    lastToken = await activeToken(primary.id);
    assert.equal((await user('primary')).email_verified, 0);
  });

  await t.test('verification holding the lock consumes a token once and prevents a concurrent resend', async () => {
    await makeEligible();
    await pool.execute(`INSERT INTO EmailOutbox(user_id, email_type, dedupe_key, payload, available_at, expires_at)
      VALUES (?, 'course_availability', ?, '{}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`, [primary.id, randomBytes(32)]);
    assert.deepEqual(await overlap(() => verify(lastToken), resend), [204, 409]);
    assert.equal((await verify(lastToken)).status, 400);
    assert.equal(await issuance(primary.id), undefined);
    const jobs = await outbox(primary.id);
    assert.deepEqual(jobs.map(job => job.status), ['cancelled', 'cancelled', 'cancelled', 'pending']);
    assert.ok(jobs.slice(0, 3).every(job => job.payload === null && job.finished_at));
    const { user } = await (await request('me', primaryCookie)).json();
    assert.equal(user.email_verified, true);
    assert.equal(user.email_verification_required, false);
    assert.equal((await request('/api/courses/options', primaryCookie)).status, 200);
    assert.equal((await request('/api/watchlist', primaryCookie)).status, 200);
    await login(request, 'primary', { verified: true, required: false });
    assert.ok(await activeToken(other.id) === otherToken, 'another account keeps its original issuance');
  });

  await t.test('resend supports existing unverified accounts and throttles IPs across accounts', async () => {
    const legacyCookie = await login(request, legacyUser.username);
    const otherCookie = await login(request, other.username);
    const headers = { 'X-Forwarded-For': '192.0.2.11' };
    const protectedResponse = await request('/api/watchlist', legacyCookie);
    assert.equal(protectedResponse.status, 403);
    assert.deepEqual(await protectedResponse.json(), restricted);
    assert.equal(await issuance(legacyUser.id), undefined);
    assert.equal((await request('resend-verification', legacyCookie, undefined, headers)).status, 404);
    const restored = async cookie => (await (await request('me', cookie)).json()).user.verification_cooldown_ms;
    assert.equal(await restored(legacyCookie), 0);
    const queued = await request('resend-verification', legacyCookie, {}, { ...headers, ...forUser(legacyUser.id) });
    assert.equal(queued.status, 202);
    const { verification_cooldown_ms: cooldown } = await queued.json();
    assert.ok(cooldown > 0 && cooldown <= 60000);
    const refreshedCooldown = await restored(legacyCookie);
    assert.ok(refreshedCooldown > 0 && refreshedCooldown <= cooldown);
    assert.equal(await restored(primaryCookie), undefined);
    await activeToken(legacyUser.id);
    assert.equal((await user(legacyUser.username)).email_verified, 0);
    for (let i = 0; i < 9; i++) {
      const path = i % 2 === 0 ? 'change-email' : 'resend-verification';
      const response = await request(path, primaryCookie, { email: 'untouched@example.invalid' }, { ...headers, ...forUser(primary.id) });
      assert.equal(response.status, 409);
    }
    const limited = await request('resend-verification', otherCookie, {}, { ...headers, ...forUser(other.id) });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal((await request('resend-verification', primaryCookie, {}, { 'X-Forwarded-For': '192.0.2.12', ...forUser(primary.id) })).status, 409);
    assert.equal((await request('logout', legacyCookie, {}, forUser(legacyUser.id))).status, 204);
    assert.equal((await request('me', legacyCookie)).status, 401);
  });

  const eligible = id => pool.execute(`UPDATE EmailVerificationTokens SET issued_at = UTC_TIMESTAMP(6) - INTERVAL 61 SECOND
    WHERE user_id = ?`, [id]);
  const correct = (cookie, id, email, headers) =>
    request('change-email', cookie, { email }, { ...forUser(id), ...headers });
  const corrected = 'corrected+alias@example.invalid';
  let otherCookie, correctedToken;

  await t.test('correction is scoped to a current unverified session with CSRF and expected-account checks', async () => {
    otherCookie = await login(request, other.username);
    const headers = { 'X-Forwarded-For': '192.0.2.121' };
    for (const [cookie, extra, status] of [
      ['', {}, 401], [otherCookie, { Origin: 'https://example.invalid' }, 403],
      [otherCookie, { 'X-Requested-With': '' }, 403], [otherCookie, { 'Content-Type': 'text/plain' }, 415],
      [otherCookie, forUser(primary.id), 409], [otherCookie, forUser(''), 409], [primaryCookie, forUser(primary.id), 409],
    ]) {
      const response = await correct(cookie, other.id, corrected, { ...headers, ...extra });
      assert.equal(response.status, status);
      if (status === 409 && cookie === otherCookie) assert.equal((await response.json()).code, 'ACCOUNT_CHANGED');
    }
    assert.equal((await user(primary.username)).email, primary.email);
    assert.equal((await user(other.username)).email, other.email);
    assert.equal(await activeToken(other.id), otherToken);
  });

  await t.test('invalid, unchanged and duplicate corrections leave the address, token and queue intact', async () => {
    const headers = { 'X-Forwarded-For': '192.0.2.122' };
    const edit = email => correct(otherCookie, other.id, email, headers);
    const invalid = await edit('student..alias@example.invalid');
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).fields.email, /Enter a single email address/);
    const unchanged = await edit(other.email.toUpperCase());
    assert.equal(unchanged.status, 400);
    assert.match((await unchanged.json()).fields.email, /different email address/);
    const cooled = await edit(corrected);
    assert.equal(cooled.status, 429);
    assert.ok(Number(cooled.headers.get('retry-after')) > 0);
    await eligible(other.id);
    const tokenBefore = await issuance(other.id);
    const jobsBefore = await outbox(other.id);
    const duplicate = await edit(` ${primary.email.toUpperCase()} `);
    assert.equal(duplicate.status, 409);
    assert.match((await duplicate.json()).fields.email, /already in use/);
    assert.equal((await user(other.username)).email, other.email);
    assert.deepEqual(await issuance(other.id), tokenBefore);
    assert.deepEqual(await outbox(other.id), jobsBefore);
  });

  await t.test('correction rolls back completely on replacement-job failure', async () => {
    const tokenBefore = await issuance(other.id);
    const jobsBefore = await outbox(other.id);
    await withDatabaseFailure('INSERT', 'EmailOutbox', async () => {
      assert.equal((await correct(otherCookie, other.id, corrected, { 'X-Forwarded-For': '192.0.2.123' })).status, 503);
    }, 1062);
    assert.equal((await user(other.username)).email, other.email);
    assert.deepEqual(await issuance(other.id), tokenBefore);
    assert.deepEqual(await outbox(other.id), jobsBefore);
  });

  await t.test('concurrent corrections serialize and the winner replaces the token and scrubs obsolete jobs', async () => {
    const headers = { 'X-Forwarded-For': '192.0.2.124' };
    await pool.execute(`INSERT INTO EmailOutbox(user_id, email_type, dedupe_key, payload, available_at, expires_at)
      VALUES (?, 'verification', ?, '{}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)),
             (?, 'course_availability', ?, '{}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
    [other.id, randomBytes(32), other.id, randomBytes(32)]);
    assert.deepEqual(await overlap(
      () => correct(otherCookie, other.id, ` ${corrected.toUpperCase()} `, headers),
      () => correct(otherCookie, other.id, 'losing@example.invalid', headers),
    ), [202, 429]);
    const { user } = await (await request('me', otherCookie)).json();
    assert.equal(user.email, corrected);
    assert.equal(user.email_verification_required, true);
    assert.equal((await issuance(other.id)).email, corrected);
    const jobs = await outbox(other.id);
    assert.deepEqual(jobs.map(job => [job.email_type, job.status]), [
      ['verification', 'cancelled'], ['verification', 'cancelled'], ['course_availability', 'pending'], ['verification', 'pending'],
    ]);
    assert.ok(jobs.slice(0, 2).every(job => job.payload === null && job.finished_at));
    correctedToken = await activeToken(other.id);
    assert.notEqual(correctedToken, otherToken);
    assert.equal((await request('verify-email', otherCookie, { token: otherToken }, forUser(other.id))).status, 400);
    assert.equal((await request('resend-verification', otherCookie, {}, { ...headers, ...forUser(other.id) })).status, 429);
  });

  await t.test('verification holding the user lock prevents correction and retains the verified address', async () => {
    await eligible(other.id);
    assert.deepEqual(await overlap(
      () => request('verify-email', otherCookie, { token: correctedToken }, forUser(other.id)),
      () => correct(otherCookie, other.id, 'too-late@example.invalid', { 'X-Forwarded-For': '192.0.2.125' }),
    ), [204, 409]);
    assert.equal((await user(other.username)).email, corrected);
    assert.equal((await user(other.username)).email_verified, 1);
    assert.equal(await issuance(other.id), undefined);
  });

  await t.test('legacy unsupported addresses cannot queue mail and can be corrected', async () => {
    await pool.execute('UPDATE Users SET email = ? WHERE id = ?', ['legacy..alias@example.invalid', legacyUser.id]);
    await eligible(legacyUser.id);
    const cookie = await login(request, legacyUser.username);
    const headers = { 'X-Forwarded-For': '192.0.2.126' };
    const resend = await request('resend-verification', cookie, {}, { ...forUser(legacyUser.id), ...headers });
    assert.equal(resend.status, 400);
    assert.equal((await resend.json()).code, 'INVALID_STORED_EMAIL');
    assert.equal((await outbox(legacyUser.id)).length, 1);
    const queued = await correct(cookie, legacyUser.id, 'fixed@example.invalid', headers);
    assert.equal(queued.status, 202);
    const { verification_cooldown_ms: cooldown } = await queued.json();
    assert.ok(cooldown > 0 && cooldown <= 60000);
    const { user: refreshed } = await (await request('me', cookie)).json();
    assert.ok(refreshed.verification_cooldown_ms > 0 && refreshed.verification_cooldown_ms <= cooldown);
    assert.equal((await issuance(legacyUser.id)).email, 'fixed@example.invalid');
    assert.ok(await activeToken(legacyUser.id));
  });
});
