const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { test } = require('node:test');
const mysql = require('mysql2/promise');
const createSync = require('../src/department-sync');
const createWatchlist = require('../src/watchlist');
const { runWorker } = require('../src/email-worker');

const observation = (status, crn = '12345') => ({ course: 'CS 100', title: 'Intro', crn,
  section: '001', status, max_enrollment: 30, current_enrollment: 20 });

async function invoke(router, method, path, req) {
  const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route;
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }, sendStatus(code) { return this.status(code); } };
  await route.stack.at(-1).handle(req, res, error => { throw error; });
  return res;
}

const sync = (pool, sections, enabled = true, subject = 'CS') => invoke(createSync(pool, 'test-token', enabled), 'post', '/department',
  { body: { subject, term: '202710', sections } });
const changeWatch = (pool, method, userId, sectionId, body) => invoke(createWatchlist(pool, {
  sessionMiddleware() {}, requireAuth() {}, requireMutation() {},
}), method, '/:sectionId', { user: { id: userId }, params: { sectionId: String(sectionId) }, body });
const dedupe = (sectionId, revision, watchId) => createHash('sha256')
  .update(`course_availability:v1\0${sectionId}:${revision}:${watchId}`).digest();

// Pause the first route with its real row lock held and start the second route
// before releasing it, so both possible commit orders can be exercised.
async function overlap(pool, first, second) {
  const firstLocked = Promise.withResolvers();
  const secondEntered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const gated = (pattern, pause) => ({ async getConnection() {
    const connection = await pool.getConnection();
    const execute = connection.execute.bind(connection);
    connection.execute = async (sql, params) => {
      const pending = execute(sql, params);
      if (!pattern.test(sql)) return pending;
      if (!pause) {
        secondEntered.resolve();
        return pending;
      }
      const result = await pending;
      firstLocked.resolve();
      await release.promise;
      return result;
    };
    return connection;
  } });
  const running = first.run(gated(first.lock, true));
  let pair;
  try {
    await Promise.race([firstLocked.promise, running.then(() => assert.fail('first route must lock the watch'))]);
    const waiting = second.run(gated(second.lock, false));
    pair = Promise.all([running, waiting]);
    await Promise.race([secondEntered.promise, waiting.then(() => assert.fail('second route must attempt to lock the watch'))]);
  } finally {
    release.resolve();
  }
  return (await pair).map(response => response.statusCode);
}

test('MariaDB course notification production, cancellation, and concurrency', {
  skip: !process.env.TEST_DB_PORT && 'Set TEST_DB_PORT to a disposable MariaDB server only', timeout: 30000,
}, async t => {
  const database = `course_notification_test_${randomBytes(6).toString('hex')}`;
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

  const readSection = async (crn = '12345') => (await pool.execute(`SELECT id, status, is_active,
    CAST(status_revision AS CHAR) AS revision, last_checked_at FROM Sections WHERE term = '202710' AND crn = ?`, [crn]))[0][0];
  const jobs = async () => (await pool.query(`SELECT id, user_id, email_type, dedupe_key, status, finished_at, last_error_code,
    CAST(payload AS CHAR) AS payload, TIMESTAMPDIFF(SECOND, available_at, expires_at) AS lifetime,
    available_at <= UTC_TIMESTAMP(6) AS available FROM EmailOutbox ORDER BY id`))[0];
  const ingest = async (status, revision, changes, enabled = true) => {
    const response = await sync(pool, [observation(status)], enabled);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.status_changes, changes);
    const section = await readSection();
    assert.equal(section.status, status);
    assert.equal(section.revision, revision);
    return section.id;
  };
  const patch = (userId, sectionId, enabled, db = pool) =>
    changeWatch(db, 'patch', userId, sectionId, { notifications_enabled: enabled });
  const remove = (userId, sectionId, db = pool) => changeWatch(db, 'delete', userId, sectionId, {});
  const insertMarkerJob = async (userId, type, key, payload) => (await pool.execute(`INSERT INTO EmailOutbox
    (user_id, email_type, dedupe_key, payload, available_at, expires_at)
    VALUES (?, ?, ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6) + INTERVAL 1 HOUR)`,
    [userId, type, key, JSON.stringify(payload)]))[0].insertId;

  const sectionId = await ingest('CLOSED', '0', 0);
  assert.deepEqual(await jobs(), [], 'first observation creates no job');
  await pool.query(`INSERT INTO Users (id, username, email, password_hash, email_verified) VALUES
    (1, 'alice', 'alice@example.invalid', 'unused', TRUE), (2, 'bob', 'bob@example.invalid', 'unused', TRUE),
    (3, 'chris', 'chris@example.invalid', 'unused', TRUE), (4, 'drew', 'drew@example.invalid', 'unused', FALSE)`);
  await pool.execute(`INSERT INTO Watchlists (id, user_id, section_id, notifications_enabled)
    VALUES (11, 1, ?, TRUE), (12, 2, ?, TRUE), (13, 3, ?, FALSE), (14, 4, ?, TRUE)`, Array(4).fill(sectionId));

  await t.test('both transitions and repeated cycles enqueue once per opted-in verified watcher', async () => {
    assert.equal(await ingest('CLOSED', '0', 0), sectionId);
    assert.deepEqual(await jobs(), []);

    for (const [status, revision] of [['OPEN', '1'], ['CLOSED', '2'], ['OPEN', '3']]) {
      assert.equal(await ingest(status, revision, 1), sectionId);
      assert.equal(await ingest(status, revision, 0), sectionId);
      const all = await jobs();
      const pending = all.filter(job => job.status === 'pending').sort((a, b) => a.user_id - b.user_id);
      assert.deepEqual(pending.map(job => job.user_id), [1, 2]);
      assert.ok(all.filter(job => job.status !== 'pending').every(job =>
        job.status === 'cancelled' && job.payload === null && job.finished_at && job.last_error_code === 'section_superseded'));
      for (const [index, name] of ['alice', 'bob'].entries()) {
        const job = pending[index];
        assert.equal(job.status, 'pending');
        assert.equal(job.email_type, 'course_availability');
        assert.equal(Number(job.lifetime), 3600);
        assert.equal(job.available, 1);
        assert.deepEqual(job.dedupe_key, dedupe(sectionId, revision, 11 + index));
        assert.deepEqual(JSON.parse(job.payload), { watchlist_id: 11 + index, section_id: sectionId,
          status_revision: revision, status,
          recipient_email_sha256: createHash('sha256').update(`${name}@example.invalid`).digest('hex') });
      }
    }
    assert.equal(new Set((await jobs()).map(job => job.dedupe_key.toString('hex'))).size, 6);
  });

  await t.test('omission, cancellation transitions, reactivation, legacy NULL and disabled email produce no jobs', async () => {
    const before = await readSection();
    const originalJobs = await jobs();
    assert.equal((await sync(pool, [])).body.status_changes, 0);
    assert.deepEqual(await readSection(), before);
    assert.deepEqual(await jobs(), originalJobs);
    await ingest('CANCELLED', '4', 1);
    await ingest('CLOSED', '5', 1);
    for (const [status, revision] of [['CLOSED', '6'], ['OPEN', '7']]) {
      await pool.execute('UPDATE Sections SET is_active = FALSE WHERE id = ?', [sectionId]);
      await ingest(status, revision, 0);
      assert.equal((await readSection()).is_active, 1);
    }
    await ingest('CLOSED', '8', 1, false);
    const [legacy] = await pool.execute("INSERT INTO Sections (subject, term, crn) VALUES ('CS', '202710', '23456')");
    await pool.execute('INSERT INTO Watchlists (user_id, section_id, notifications_enabled) VALUES (1, ?, TRUE)', [legacy.insertId]);
    assert.equal((await sync(pool, [observation('OPEN', '23456')])).body.status_changes, 1);
    assert.equal((await readSection('23456')).revision, '1');
    const after = await jobs();
    assert.deepEqual(after.map(job => job.id), originalJobs.map(job => job.id));
    for (const [index, job] of after.entries()) {
      if (originalJobs[index].status === 'pending') {
        assert.equal(job.status, 'cancelled');
        assert.equal(job.payload, null);
        assert.equal(job.last_error_code, 'section_superseded');
      } else assert.deepEqual(job, originalJobs[index]);
    }
  });

  await t.test('deduplication preserves an existing job and unrelated duplicate errors roll back the snapshot', async () => {
    const existingKey = dedupe(sectionId, '9', 11);
    const existingId = await insertMarkerJob(1, 'course_availability', existingKey, { watchlist_id: 11 });
    await pool.execute("UPDATE EmailOutbox SET status = 'accepted', payload = NULL, finished_at = UTC_TIMESTAMP(6) WHERE id = ?", [existingId]);
    await ingest('OPEN', '9', 1);
    const afterDuplicate = await jobs();
    assert.equal(afterDuplicate.length, 8);
    assert.equal(afterDuplicate.find(job => job.dedupe_key.equals(existingKey)).status, 'accepted');
    assert.equal(afterDuplicate.filter(job => job.dedupe_key.equals(existingKey)).length, 1);

    await pool.query("UPDATE Sections SET last_checked_at = '2000-01-01'; UPDATE DepartmentSyncs SET last_synced_at = '2000-01-01'");
    const before = await readSection();
    const readSync = async () => (await pool.query('SELECT last_synced_at FROM DepartmentSyncs'))[0];
    const previousSync = await readSync();
    await pool.query(`CREATE TRIGGER reject_course_job BEFORE INSERT ON EmailOutbox FOR EACH ROW
      BEGIN IF NEW.user_id = 2 THEN
        SIGNAL SQLSTATE '23000' SET MYSQL_ERRNO = 1062, MESSAGE_TEXT = 'Injected unrelated duplicate';
      END IF; END`);
    try {
      await assert.rejects(sync(pool, [{ ...observation('CLOSED'), title: 'Rollback title' }]), { code: 'ER_DUP_ENTRY' });
      assert.deepEqual(await readSection(), before);
      assert.deepEqual(await readSync(), previousSync);
      assert.equal((await pool.query('SELECT title FROM Courses'))[0][0].title, 'Intro');
      assert.deepEqual(await jobs(), afterDuplicate);
    } finally { await pool.query('DROP TRIGGER reject_course_job'); }
    await ingest('CLOSED', '10', 1);
  });

  await t.test('opt-out and deletion scrub only pending jobs for the owned watch', async () => {
    const [[otherWatch]] = await pool.query('SELECT id FROM Watchlists WHERE user_id = 1 AND id <> 11');
    const unrelated = await insertMarkerJob(1, 'course_availability', randomBytes(32), { watchlist_id: otherWatch.id });
    const verification = await insertMarkerJob(1, 'verification', randomBytes(32), { nonce: 'fixture' });
    assert.equal((await patch(1, sectionId, false)).statusCode, 200);
    const beforeEnable = await jobs();
    const cancelled = beforeEnable.filter(job => job.user_id === 1 && job.last_error_code === 'notifications_disabled');
    assert.equal(cancelled.length, 1);
    assert.ok(cancelled.every(job => job.finished_at && job.payload === null && job.last_error_code === 'notifications_disabled'));
    for (const id of [unrelated, verification]) assert.equal(beforeEnable.find(job => job.id === id).status, 'pending');
    assert.equal(beforeEnable.filter(job => job.status === 'accepted').length, 1);
    assert.equal(beforeEnable.filter(job => job.user_id === 2 && job.status === 'pending').length, 1);

    assert.equal((await patch(1, sectionId, true)).statusCode, 200);
    assert.deepEqual(await jobs(), beforeEnable);
    await ingest('OPEN', '11', 1);
    await pool.query(`CREATE TRIGGER reject_cancellation BEFORE UPDATE ON EmailOutbox FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Injected cancellation error'`);
    try {
      const beforeFailure = await jobs();
      await assert.rejects(patch(1, sectionId, false), { code: 'ER_SIGNAL_EXCEPTION' });
      await assert.rejects(remove(1, sectionId), { code: 'ER_SIGNAL_EXCEPTION' });
      assert.equal((await pool.query('SELECT notifications_enabled FROM Watchlists WHERE id = 11'))[0][0].notifications_enabled, 1);
      assert.deepEqual(await jobs(), beforeFailure);
    } finally { await pool.query('DROP TRIGGER reject_cancellation'); }
    assert.equal((await remove(1, sectionId)).statusCode, 204);
    const after = await jobs();
    const removed = after.find(job => job.dedupe_key.equals(dedupe(sectionId, '11', 11)));
    assert.equal(removed.status, 'cancelled');
    assert.equal(removed.payload, null);
    assert.equal(removed.last_error_code, 'watch_deleted');
    assert.ok(removed.finished_at);
    for (const id of [unrelated, verification]) assert.equal(after.find(job => job.id === id).status, 'pending');
    assert.equal(after.filter(job => job.status === 'accepted').length, 1);
  });

  await t.test('overlapping sync, opt-out and deletion leave no eligible job for the removed preference', async () => {
    const raceCrn = '34567';
    await sync(pool, [observation('CLOSED', raceCrn)]);
    const { id } = await readSection(raceCrn);
    const [watch] = await pool.execute('INSERT INTO Watchlists (user_id, section_id, notifications_enabled) VALUES (2, ?, TRUE)', [id]);
    const watchId = watch.insertId;
    const snapshot = status => ({ lock: /LOCK IN SHARE MODE/, run: db => sync(db, [observation(status, raceCrn)]) });
    const optOut = { lock: /SELECT id FROM Watchlists/, run: db => patch(2, id, false, db) };
    const deleteWatch = { lock: /SELECT id FROM Watchlists/, run: db => remove(2, id, db) };
    const jobFor = async revision => (await jobs()).find(job => job.dedupe_key.equals(dedupe(id, revision, watchId)));

    assert.deepEqual(await overlap(pool, snapshot('OPEN'), optOut), [200, 200]);
    const cancelled = await jobFor('1');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.payload, null);
    assert.equal(cancelled.last_error_code, 'notifications_disabled');

    await patch(2, id, true);
    assert.deepEqual(await overlap(pool, optOut, snapshot('CLOSED')), [200, 200]);
    assert.equal(await jobFor('2'), undefined);

    await patch(2, id, true);
    assert.deepEqual(await overlap(pool, deleteWatch, snapshot('OPEN')), [204, 200]);
    assert.equal(await jobFor('3'), undefined);

    const [replacement] = await pool.execute('INSERT INTO Watchlists (user_id, section_id, notifications_enabled) VALUES (2, ?, TRUE)', [id]);
    assert.deepEqual(await overlap(pool, snapshot('CLOSED'), deleteWatch), [200, 204]);
    const deleted = (await jobs()).find(job => job.dedupe_key.equals(dedupe(id, '4', replacement.insertId)));
    assert.equal(deleted.status, 'cancelled');
    assert.equal(deleted.payload, null);
    assert.equal(deleted.last_error_code, 'watch_deleted');
    assert.equal((await readSection(raceCrn)).revision, '4');
  });

  await t.test('large unsigned revisions keep their exact decimal value in payloads and dedupe keys', async () => {
    const crn = '23456';
    const { id } = await readSection(crn);
    const [[watch]] = await pool.execute('SELECT id FROM Watchlists WHERE user_id = 1 AND section_id = ?', [id]);
    await pool.execute('UPDATE Sections SET status_revision = 9007199254740993 WHERE id = ?', [id]);
    assert.equal((await sync(pool, [observation('CLOSED', crn)])).body.status_changes, 1);
    const revision = '9007199254740994';
    assert.equal((await readSection(crn)).revision, revision);
    const job = (await jobs()).find(job => job.dedupe_key.equals(dedupe(id, revision, watch.id)));
    assert.equal(JSON.parse(job.payload).status_revision, revision);
  });

  await t.test('an existing opt-in starts receiving jobs on new transitions after verification', async () => {
    await pool.query('UPDATE Users SET email_verified = TRUE WHERE id = 4');
    await ingest('OPEN', '11', 0);
    assert.equal((await jobs()).filter(job => job.user_id === 4).length, 0);
    await ingest('CLOSED', '12', 1);
    const [job] = (await jobs()).filter(job => job.user_id === 4);
    assert.deepEqual(job.dedupe_key, dedupe(sectionId, '12', 14));
  });

  await t.test('superseding a section uses the user index and leaves other jobs unchanged', async () => {
    const crn = '56789';
    const otherCrn = '56790';
    assert.equal((await sync(pool, [observation('CLOSED', crn), observation('CLOSED', otherCrn)])).statusCode, 200);
    const { id } = await readSection(crn);
    const { id: otherSection } = await readSection(otherCrn);
    const [watch] = await pool.execute('INSERT INTO Watchlists (user_id, section_id, notifications_enabled) VALUES (2, ?, TRUE)', [id]);
    await pool.execute('INSERT INTO Watchlists (user_id, section_id, notifications_enabled) VALUES (2, ?, TRUE)', [otherSection]);
    await sync(pool, [observation('OPEN', crn), observation('OPEN', otherCrn)]);
    const payload = { watchlist_id: watch.insertId, section_id: id, status_revision: '1' };
    const verification = await insertMarkerJob(2, 'verification', randomBytes(32), payload);
    const otherUser = await insertMarkerJob(3, 'course_availability', randomBytes(32), payload);
    const future = await insertMarkerJob(2, 'course_availability', randomBytes(32), { ...payload, status_revision: '3' });
    const mismatchedSection = await insertMarkerJob(2, 'course_availability', randomBytes(32), { ...payload, section_id: otherSection });
    const before = await jobs();
    let plans = 0;
    const explained = { async getConnection() {
      const connection = await pool.getConnection();
      const execute = connection.execute.bind(connection);
      connection.execute = async (sql, params) => {
        if (sql.includes("'section_superseded'")) {
          const [[plan]] = await execute(`EXPLAIN ${sql}`, params);
          assert.equal(plan.key, 'idx_email_outbox_user');
          plans++;
        }
        return execute(sql, params);
      };
      return connection;
    } };
    assert.equal((await sync(explained, [observation('CANCELLED', crn)])).statusCode, 200);
    assert.equal(plans, 1);
    const after = await jobs();
    const staleKey = dedupe(id, '1', watch.insertId);
    const stale = after.find(job => job.dedupe_key.equals(staleKey));
    assert.deepEqual([stale.status, stale.payload, stale.last_error_code], ['cancelled', null, 'section_superseded']);
    assert.deepEqual(after.filter(job => !job.dedupe_key.equals(staleKey)),
      before.filter(job => !job.dedupe_key.equals(staleKey)));
    for (const kept of [verification, otherUser, future, mismatchedSection]) {
      assert.equal(after.find(job => job.id === kept).status, 'pending');
    }
  });

  await t.test('ingestion can supersede a job reserved by the worker before SMTP starts', async () => {
    const crn = '56791';
    await sync(pool, [observation('CLOSED', crn)]);
    const { id } = await readSection(crn);
    const [watch] = await pool.execute('INSERT INTO Watchlists (user_id, section_id, notifications_enabled) VALUES (2, ?, TRUE)', [id]);
    await sync(pool, [observation('OPEN', crn)]);
    const key = dedupe(id, '1', watch.insertId);
    await pool.execute("UPDATE EmailOutbox SET available_at = '2000-01-01' WHERE dedupe_key = ?", [key]);
    const reserved = Promise.withResolvers();
    const release = Promise.withResolvers();
    const checked = Promise.withResolvers();
    const workerPool = { async getConnection() {
      const connection = await pool.getConnection();
      const execute = connection.execute.bind(connection);
      let checkingReservedJob = false;
      connection.execute = async (query, params) => {
        const result = await execute(query, params);
        if (query.sql.includes('AS sendable')) {
          assert.equal(result[0][0].sendable, 1);
          reserved.resolve();
          await release.promise;
          checkingReservedJob = true;
        } else if (checkingReservedJob && query.sql.includes('FROM Watchlists w INNER JOIN Users')) {
          checked.resolve(result[0]);
        }
        return result;
      };
      return connection;
    } };
    const controller = new AbortController();
    let sends = 0;
    const processing = runWorker(workerPool,
      { enabled: true, origin: 'https://fixture.invalid', lockName: `njit:email-worker:${database}`,
        mailer: { async send() { sends++; return { status: 'accepted' }; } } },
      { signal: controller.signal, log() {} });
    try {
      const earlyExit = processing.then(() => assert.fail('Worker stopped before the final read'));
      await Promise.race([reserved.promise, earlyExit]);
      assert.equal((await sync(pool, [observation('CANCELLED', crn)])).statusCode, 200);
      release.resolve();
      assert.deepEqual(await Promise.race([checked.promise, earlyExit]), []);
    } finally {
      controller.abort();
      release.resolve();
      await processing;
    }
    const stale = (await jobs()).find(job => job.dedupe_key.equals(key));
    assert.deepEqual([stale.status, stale.last_error_code, sends], ['cancelled', 'section_superseded', 0]);
  });

  await t.test('concurrent first observations by different departments preserve the winning CRN owner', async () => {
    const crn = '45678';
    const bothRead = Promise.withResolvers();
    let reads = 0;
    const concurrent = { async getConnection() {
      const connection = await pool.getConnection();
      const execute = connection.execute.bind(connection);
      connection.execute = async (sql, params) => {
        const result = await execute(sql, params);
        if (sql.includes('FROM Sections WHERE term = ? AND crn = ? FOR UPDATE')) {
          assert.deepEqual(result[0], []);
          if (++reads === 2) bothRead.resolve();
          await bothRead.promise;
        }
        return result;
      };
      return connection;
    } };
    const submissions = [['CS', 'OPEN'], ['IT', 'CLOSED']];
    const results = await Promise.all(submissions.map(([subject, status]) => sync(concurrent,
      [{ ...observation(status, crn), course: `${subject} 999` }], true, subject)));
    assert.deepEqual(results.map(response => response.statusCode).sort(), [200, 409]);
    const [subject, status] = submissions[results.findIndex(response => response.statusCode === 200)];
    const [[stored]] = await pool.execute(`SELECT s.subject, s.status, c.subject AS course_subject FROM Sections s
      JOIN Courses c ON c.id = s.course_id WHERE s.term = '202710' AND s.crn = ?`, [crn]);
    assert.deepEqual(stored, { subject, status, course_subject: subject });
  });
});
