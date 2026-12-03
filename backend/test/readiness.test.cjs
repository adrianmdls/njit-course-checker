const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { test } = require('node:test');
const mysql = require('mysql2/promise');
const { grantApplicationPrivileges } = require('../../infrastructure/db-initializer/init-db.cjs');
const { validateApplicationDatabase, validateWorkerDatabase } = require('../src/db-readiness');
const createReadiness = require('../src/readiness');

test('worker health URL accepts an internal service URL and rejects invalid configuration safely', () => {
  assert.doesNotThrow(() => createReadiness(null, { EMAIL_ENABLED: 'true', EMAIL_WORKER_HEALTH_URL: 'http://worker:3001/health' }));
  for (const url of ['ftp://worker/health', 'http://worker/health?value=private', 'http://user:private@worker/health']) {
    assert.throws(() => createReadiness(null, { EMAIL_ENABLED: 'true', EMAIL_WORKER_HEALTH_URL: url }),
      error => error.message.includes('EMAIL_WORKER_HEALTH_URL') && !error.message.includes('private'));
  }
});

test('runtime readiness shares five bounded queries and recovers after cached failures', async t => {
  let now = 0;
  let connected = true;
  let writable = 1;
  t.mock.method(performance, 'now', () => now);
  const gate = Promise.withResolvers();
  const queries = [];
  const readiness = createReadiness({ async query({ sql, timeout }) {
    assert.equal(timeout, 3000);
    queries.push(sql);
    await gate.promise;
    if (!connected) throw Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' });
    return [[{ writable }]];
  } }, { EMAIL_ENABLED: 'false' });
  const ready = { status: 'ready', database: 'ready', email: 'disabled' };
  const unavailable = { status: 'unavailable', database: 'unavailable', email: 'disabled' };
  const first = readiness.snapshot();
  const second = readiness.snapshot();
  assert.equal(queries.length, 1);
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [ready, ready]);
  assert.deepEqual(queries.slice(0, 4).map(sql => /^SELECT .+ FROM (\w+) LIMIT 0$/.exec(sql)?.[1]),
    ['Users', 'sessions', 'Courses', 'Sections']);
  assert.match(queries[4], /@@global\.read_only.+@@session\.tx_read_only/s);
  now = 9999;
  assert.deepEqual(await readiness.snapshot(), ready);
  assert.equal(queries.length, 5);

  now = 10000;
  connected = false;
  assert.deepEqual(await readiness.snapshot(), unavailable);
  connected = true;
  assert.deepEqual(await readiness.snapshot(), unavailable);
  assert.equal(queries.length, 6);
  now += 10000;
  writable = 0;
  assert.deepEqual(await readiness.snapshot(), unavailable);
  assert.equal(queries.length, 11);
  now += 10000;
  writable = 1;
  assert.deepEqual(await readiness.snapshot(), ready);
  assert.equal(queries.length, 16);
});

test('MariaDB readiness rejects missing and partial migrations and verifies application and worker grants', {
  skip: !process.env.TEST_DB_PORT && 'Set TEST_DB_PORT to a disposable MariaDB server only', timeout: 30000,
}, async t => {
  const suffix = randomBytes(6).toString('hex');
  const database = `readiness_${suffix}`;
  const appUser = `app_${suffix}`;
  const workerUser = `worker_${suffix}`;
  const password = 'fixture-only-readiness-password';
  const config = { host: process.env.TEST_DB_HOST || '127.0.0.1', port: Number(process.env.TEST_DB_PORT),
    user: 'root', password: process.env.TEST_DB_PASSWORD || 'test-only-password', multipleStatements: true };
  const admin = await mysql.createConnection(config);
  await admin.query(`CREATE DATABASE ${database}`);
  const root = mysql.createPool({ ...config, database });
  const app = mysql.createPool({ ...config, database, user: appUser, password });
  const worker = mysql.createPool({ ...config, database, user: workerUser, password });
  t.after(async () => {
    try {
      await Promise.all([root.end(), app.end(), worker.end()]);
      await admin.query(`DROP DATABASE ${database}; DROP USER IF EXISTS '${appUser}'@'%', '${workerUser}'@'%'`);
    } finally { await admin.end(); }
  });
  const legacy = await readFile(`${__dirname}/fixtures/pre-email-schema.sql`, 'utf8');
  await root.query(legacy.replace('USE njit_course_checker;', `USE ${database};`));
  const migration = await readFile(`${__dirname}/../../database/migrations/06-email-outbox.sql`, 'utf8');
  const [first, ...rest] = migration.split(';');
  const validate = pool => validateApplicationDatabase(pool, true);
  const start = (user, dbPassword) => spawnSync(process.execPath, ['src/server.js'], {
    cwd: `${__dirname}/..`, encoding: 'utf8', timeout: 6000,
    env: { APP_ENV: 'development', APP_ORIGIN: 'http://localhost:8080',
      DB_HOST: config.host, DB_PORT: String(config.port), DB_NAME: database, DB_USER: user, DB_PASSWORD: dbPassword,
      SESSION_SECRET: password, SEARCH_TERMS: '["202710"]', EMAIL_ENABLED: 'true', EMAIL_TOKEN_ENCRYPTION_KEY: 'a'.repeat(64) },
  });

  await t.test('missing and partial migrations prevent startup without exposing SQL or database secrets', async () => {
    await assert.rejects(validate(root), /SELECT on Sections.*migration 06/);
    const missing = start(config.user, config.password);
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /Backend startup failed: Missing required database schema.*migration 06/);
    assert.doesNotMatch(missing.stderr, /status_revision|mysql2|fixture-only|SELECT id,/);
    assert.doesNotMatch(missing.stdout, /Backend listening/);
    await root.query(first);
    await assert.rejects(validate(root), /SELECT on Watchlists.*migration 06/);
    await root.query(rest.join(';'));
    await validate(root);
    // Evaluate both MariaDB representations without changing the fixture server's global mode.
    for (const [mode, expected] of [['0', 'ready'], ['1', 'unavailable'], ["'OFF'", 'ready'], ["'ON'", 'unavailable']]) {
      const pool = { query: ({ sql, timeout }) => root.query({ sql: sql.replace('@@global.read_only', mode), timeout }) };
      assert.equal((await createReadiness(pool, {}).snapshot()).database, expected, mode);
      if (expected === 'unavailable') await assert.rejects(validate(pool), /MariaDB is read-only/);
    }
    await root.query('ALTER TABLE EmailOutbox DROP INDEX uq_email_outbox_dedupe');
    await assert.rejects(validate(root), /Missing required unique key on EmailOutbox/);
    await root.query('ALTER TABLE EmailOutbox ADD UNIQUE KEY uq_email_outbox_dedupe (dedupe_key)');
    await root.query('ALTER TABLE EmailOutbox DROP CONSTRAINT chk_email_outbox_attempts');
    await assert.rejects(validate(root), /chk_email_outbox_attempts/);
    await root.query('ALTER TABLE EmailOutbox ADD CONSTRAINT chk_email_outbox_attempts CHECK (attempt_count <= 3)');
  });

  await t.test('column-level grants suffice and missing write privileges fail startup without modifying data', async () => {
    await admin.query(`CREATE USER '${appUser}'@'%' IDENTIFIED BY ?`, [password]);
    await grantApplicationPrivileges({ query: sql => admin.query(sql.replace("'njit_app'@'%'", `'${appUser}'@'%'`)) }, database, {});
    await validate(app);
    for (const [grant, action] of [['UPDATE (password_hash)', 'UPDATE'], ['DELETE', 'DELETE FROM']]) {
      await admin.query(`REVOKE ${grant} ON ${database}.Users FROM '${appUser}'@'%'`);
      try {
        assert.equal((await createReadiness(app, {}).snapshot()).database, 'ready');
        await assert.rejects(validateApplicationDatabase(app, false), new RegExp(`Database access denied for ${action} Users`));
      }
      finally { await admin.query(`GRANT ${grant} ON ${database}.Users TO '${appUser}'@'%'`); }
    }
    await admin.query(`REVOKE UPDATE (email) ON ${database}.Users FROM '${appUser}'@'%'`);
    await assert.rejects(validate(app), /Database access denied for UPDATE Users/);
    await validateApplicationDatabase(app, false);
    const denied = start(appUser, password);
    assert.equal(denied.status, 1, denied.stderr);
    assert.match(denied.stderr, /Database access denied for UPDATE Users.*documented account grants/);
    assert.doesNotMatch(denied.stderr, /fixture-only|password_hash/);
    assert.doesNotMatch(denied.stdout, /Backend listening/);
    for (const table of ['Users', 'sessions', 'EmailVerificationTokens', 'EmailOutbox']) {
      const [[{ total }]] = await root.query(`SELECT COUNT(*) AS total FROM ${table}`);
      assert.equal(total, 0);
    }
  });

  await t.test('runtime readiness detects revoked reads on each checked table', async () => {
    for (const table of ['Users', 'sessions', 'Courses', 'Sections']) {
      await admin.query(`REVOKE SELECT ON ${database}.${table} FROM '${appUser}'@'%'`);
      try { assert.equal((await createReadiness(app, {}).snapshot()).database, 'unavailable', table); }
      finally { await admin.query(`GRANT SELECT ON ${database}.${table} TO '${appUser}'@'%'`); }
    }
    assert.equal((await createReadiness(app, {}).snapshot()).database, 'ready');
  });

  await t.test('scoped accounts reject missing and incompatible migration constraints under either email setting', async () => {
    // The preceding test revoked only the email correction grant. Restore it for these checks.
    await admin.query(`GRANT UPDATE (email) ON ${database}.Users TO '${appUser}'@'%'`);
    const connection = await app.getConnection();
    try {
      await connection.query('SET SESSION sql_quote_show_create = 0');
      await validate(connection);
      await connection.query('SET SESSION sql_quote_show_create = 1');
      await connection.query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@sql_mode, ''), 'ANSI_QUOTES')");
      await validate(connection);
    } finally { connection.destroy(); }

    await root.query('ALTER TABLE EmailVerificationTokens DROP FOREIGN KEY fk_email_verification_user');
    await assert.rejects(validate(app), /Missing or incompatible database foreign key fk_email_verification_user/);
    await assert.rejects(validateApplicationDatabase(app, false), /fk_email_verification_user/);
    await root.query(`ALTER TABLE EmailVerificationTokens ADD CONSTRAINT fk_email_verification_user
      FOREIGN KEY (user_id) REFERENCES Users (id) ON DELETE CASCADE`);
    await root.query('ALTER TABLE EmailOutbox DROP FOREIGN KEY fk_email_outbox_user');
    await root.query(`ALTER TABLE EmailOutbox ADD CONSTRAINT fk_email_outbox_user
      FOREIGN KEY (user_id) REFERENCES Users (id) ON DELETE RESTRICT`);
    await assert.rejects(validate(app), /Missing or incompatible database foreign key fk_email_outbox_user/);
    await root.query('ALTER TABLE EmailOutbox DROP FOREIGN KEY fk_email_outbox_user');
    await root.query(`ALTER TABLE EmailOutbox ADD CONSTRAINT fk_email_outbox_user
      FOREIGN KEY (user_id) REFERENCES Users (id) ON DELETE CASCADE`);

    await root.query('ALTER TABLE Watchlists DROP CONSTRAINT chk_watchlist_notifications');
    await assert.rejects(validate(app), /Missing database constraint chk_watchlist_notifications on Watchlists/);
    await root.query('ALTER TABLE Watchlists ADD CONSTRAINT chk_watchlist_notifications CHECK (notifications_enabled IN (0, 1))');
    await root.query('ALTER TABLE Watchlists DROP FOREIGN KEY fk_watchlist_user');
    await assert.rejects(validate(app), /Missing or incompatible database foreign key fk_watchlist_user/);
    await root.query('ALTER TABLE Watchlists ADD CONSTRAINT fk_watchlist_user FOREIGN KEY (user_id) REFERENCES Users (id) ON DELETE CASCADE');
    await validate(app);
  });

  await t.test('the worker uses its reviewed permissions and detects missing writes even with an empty queue', async () => {
    await admin.query(`CREATE USER '${workerUser}'@'%' IDENTIFIED BY ?`, [password]);
    const grants = await readFile(`${__dirname}/../../database/email-worker-grants.sql`, 'utf8');
    await admin.query(grants.replaceAll('njit_course_checker.', `${database}.`).replaceAll("'njit_email_worker'@'%'", `'${workerUser}'@'%'`));
    await validateWorkerDatabase(sql => worker.execute(sql));
    await admin.query(`REVOKE UPDATE (attempt_count) ON ${database}.EmailOutbox FROM '${workerUser}'@'%'`);
    await assert.rejects(validateWorkerDatabase(sql => worker.execute(sql)), /Database access denied for UPDATE EmailOutbox/);
  });
});
