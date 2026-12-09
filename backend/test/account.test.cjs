const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { test } = require('node:test');
const argon2 = require('argon2');
const express = require('express');
const mysql = require('mysql2/promise');
const createAuth = require('../src/auth');
const createCourses = require('../src/courses');
const { validateApplicationDatabase } = require('../src/db-readiness');
const { grantApplicationPrivileges } = require('../../infrastructure/db-initializer/init-db.cjs');

const original = 'the original fixture password';
const replacement = 'the replacement fixture password';
const origin = 'http://localhost:8080';

function gate() {
  return { entered: Promise.withResolvers(), release: Promise.withResolvers() };
}

async function pause(gate) {
  gate.entered.resolve();
  await gate.release.promise;
}

test('MariaDB account mutations using the AWS application grants', {
  skip: !process.env.TEST_DB_PORT && 'Set TEST_DB_PORT to a disposable MariaDB server only', timeout: 45000,
}, async t => {
  const database = `account_test_${randomBytes(6).toString('hex')}`;
  const applicationUser = `app_${database}`;
  const config = { host: process.env.TEST_DB_HOST || '127.0.0.1', port: Number(process.env.TEST_DB_PORT),
    user: 'root', password: process.env.TEST_DB_PASSWORD || 'test-only-password' };
  const admin = await mysql.createConnection(config);
  const root = mysql.createPool({ ...config, database, multipleStatements: true });
  const pool = mysql.createPool({ ...config, database, user: applicationUser, password: 'fixture-account-db-password' });
  let auth, server, url, beforeWrite, afterLoginRead;
  let failSessionSave = false;
  let failAccountWrite;
  const gates = [];
  function holdNext() {
    const next = gate();
    gates.push(next);
    return next;
  }
  const appPool = {
    async query(sql, params) {
      if (failSessionSave && typeof sql === 'string' && sql.startsWith('INSERT INTO ??')) {
        failSessionSave = false;
        throw Object.assign(new Error('Test session store failure'), { code: 'ECONNRESET' });
      }
      return pool.query(sql, params);
    },
    async execute(sql, params) {
      const result = await pool.execute(sql, params);
      if (afterLoginRead && sql.includes('FROM Users WHERE username = ?')) {
        const current = afterLoginRead;
        afterLoginRead = null;
        await pause(current);
      }
      return result;
    },
    async getConnection() {
      const connection = await pool.getConnection();
      return {
        beginTransaction: () => connection.beginTransaction(), commit: () => connection.commit(),
        rollback: () => connection.rollback(), release: () => connection.release(), destroy: () => connection.destroy(),
        async execute(sql, params) {
          if (beforeWrite && sql.endsWith('FOR UPDATE')) {
            const current = beforeWrite;
            beforeWrite = null;
            await pause(current);
          }
          const result = await connection.execute(sql, params);
          if (failAccountWrite && sql.startsWith(failAccountWrite)) {
            failAccountWrite = null;
            throw new Error('Test transaction failure');
          }
          return result;
        },
      };
    },
  };
  async function closeAuth() {
    if (server) await new Promise(resolve => server.close(resolve));
    if (auth) await auth.close();
    server = auth = null;
  }
  t.after(async () => {
    for (const pending of gates) pending.release.resolve();
    try {
      await closeAuth();
      await Promise.all([root.end(), pool.end()]);
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.query(`DROP USER IF EXISTS '${applicationUser}'@'%'`);
    } finally { await admin.end(); }
  });
  async function restartAuth() {
    await closeAuth();
    auth = await createAuth(appPool);
    const app = express();
    app.use('/api/auth', auth.router);
    app.use('/api/courses', createCourses(appPool, auth));
    app.use((error, req, res, _next) => res.status(500).json({ error: 'Unexpected test request failure', code: error.code }));
    server = await new Promise((resolve, reject) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      listener.once('error', reject);
    });
    url = `http://127.0.0.1:${server.address().port}`;
  }

  await admin.query(`CREATE DATABASE ${database}`);
  await admin.query(`CREATE USER '${applicationUser}'@'%' IDENTIFIED BY 'fixture-account-db-password'`);
  const schema = await readFile(`${__dirname}/../../database/init/01-schema.sql`, 'utf8');
  await root.query(schema.replace('USE njit_course_checker;', `USE ${database};`));
  await grantApplicationPrivileges({ query: sql => admin.query(sql.replace("'njit_app'@'%'", `'${applicationUser}'@'%'`)) }, database, {});
  await validateApplicationDatabase(pool, true);
  Object.assign(process.env, { APP_ENV: 'development', APP_ORIGIN: origin, EMAIL_ENABLED: 'true',
    EMAIL_TOKEN_ENCRYPTION_KEY: 'f'.repeat(64), SESSION_SECRET: 'stable-fixture-session-secret-over-32-bytes' });
  await restartAuth();
  const hash = await argon2.hash(original);
  async function seed(username, verified = true) {
    const email = `${username}@example.invalid`;
    const [result] = await root.execute('INSERT INTO Users (username, email, password_hash, email_verified) VALUES (?, ?, ?, ?)',
      [username, email, hash, verified]);
    return { id: result.insertId, username, email };
  }
  async function request(route, { cookie, user, body, headers } = {}) {
    const response = await fetch(`${url}/api/${route}`, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(10000),
      headers: { ...(cookie && { Cookie: cookie }), ...(user && { 'X-Expected-User-Id': String(user.id) }),
        ...(body !== undefined && { 'Content-Type': 'application/json', Origin: origin, 'X-Requested-With': 'NJIT-Course-Checker' }), ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const setCookie = response.headers.getSetCookie();
    return { status: response.status, body: response.status === 204 ? null : await response.json(),
      cookie: setCookie[0]?.split(';')[0], setCookie, retryAfter: response.headers.get('Retry-After') };
  }
  const login = (user, password = original) => request('auth/login', { body: { identifier: user.username, password } });
  async function signIn(user, password) {
    const response = await login(user, password);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body.user).sort(), ['created_at', 'email', 'email_verification_required', 'email_verified', 'id', 'username']);
    return response.cookie;
  }
  const me = cookie => request('auth/me', { cookie });
  async function change(user, cookie, body = {}) {
    return request('auth/change-password', { user, cookie, body: {
      currentPassword: original, newPassword: replacement, confirmNewPassword: replacement, ...body,
    } });
  }
  const remove = (user, cookie, currentPassword = original) => request('auth/delete-account', { user, cookie, body: { currentPassword } });
  async function session(cookie) {
    const [[row]] = await root.execute('SELECT session_id, expires, data FROM sessions WHERE session_id = ?',
      [decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0]]);
    return row;
  }

  await t.test('current-password errors, mismatch, reuse and length preserve the active session', async () => {
    const user = await seed('validation');
    const cookie = await signIn(user);
    for (const [fields, key] of [
      [{ currentPassword: 'wrong' }, 'currentPassword'], [{ newPassword: 'a'.repeat(14) }, 'newPassword'],
      [{ confirmNewPassword: 'different fixture password' }, 'confirmNewPassword'],
      [{ newPassword: '🔒'.repeat(129), confirmNewPassword: '🔒'.repeat(129) }, 'newPassword'],
      [{ newPassword: original, confirmNewPassword: original }, 'newPassword'],
    ]) {
      const response = await change(user, cookie, fields);
      assert.equal(response.status, 400);
      assert.ok(response.body.fields[key]);
      assert.equal((await me(cookie)).status, 200);
    }
    const [[row]] = await root.execute('SELECT password_hash FROM Users WHERE id = ?', [user.id]);
    assert.equal(row.password_hash === hash, true);
  });

  await t.test('both mutations require a bound session and same-origin JSON while password changes require verification', async () => {
    const user = await seed('guards');
    const pending = await seed('unverified', false);
    const cookie = await signIn(user);
    const pendingCookie = (await login(pending)).cookie;
    for (const path of ['auth/change-password', 'auth/delete-account']) {
      const body = { currentPassword: original };
      assert.equal((await request(path, { body })).status, 401);
      for (const headers of [{ Origin: 'https://unrelated.invalid' }, { 'X-Requested-With': '' }]) {
        assert.equal((await request(path, { user, cookie, body, headers })).status, 403);
      }
      assert.equal((await request(path, { user, cookie, body, headers: { 'Content-Type': 'text/plain' } })).status, 415);
      assert.equal((await request(path, { user: pending, cookie, body })).body.code, 'ACCOUNT_CHANGED');
      assert.equal((await me(cookie)).status, 200);
    }
    assert.equal((await change(pending, pendingCookie)).body.code, 'EMAIL_VERIFICATION_REQUIRED');
    assert.equal((await request('auth/delete-account', { user, cookie: pendingCookie,
      body: { currentPassword: original } })).body.code, 'ACCOUNT_CHANGED');
    assert.equal((await remove(pending, pendingCookie, 'wrong')).status, 400);
    assert.equal((await me(pendingCookie)).body.user.email_verification_required, true);
  });

  await t.test('rotation preserves the absolute deadline and rejects legacy and replayed cookies across restart', async () => {
    const user = await seed('rotation');
    const legacy = await signIn(user);
    const legacyRow = await session(legacy);
    await root.execute('UPDATE sessions SET data = JSON_REMOVE(data, "$.credentialBinding") WHERE session_id = ?', [legacyRow.session_id]);
    assert.equal((await me(legacy)).status, 401);
    assert.equal(await session(legacy), undefined);

    const caller = await signIn(user);
    const device = await signIn(user);
    const stale = await session(device);
    const previous = await session(caller);
    const password = '🔒'.repeat(128);
    const changed = await change(user, caller, { newPassword: password, confirmNewPassword: password });
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.body, { session: 'rotated' });
    assert.notEqual(changed.cookie, caller);
    assert.equal(JSON.parse((await session(changed.cookie)).data).authenticatedAt, JSON.parse(previous.data).authenticatedAt);
    assert.equal(await session(caller), undefined);
    assert.equal((await request('courses/options', { cookie: device })).status, 401);
    await root.execute('INSERT INTO sessions (session_id, expires, data) VALUES (?, ?, ?)', [stale.session_id, stale.expires, stale.data]);
    await restartAuth();
    const denied = await me(device);
    assert.equal(denied.status, 401);
    assert.deepEqual(denied.setCookie, []);
    assert.equal((await me(changed.cookie)).status, 200);
    assert.equal((await login(user)).status, 401);
    await signIn(user, password);
  });

  await t.test('password remains changed if issuing the fresh session fails', async () => {
    const user = await seed('failed_rotation');
    const caller = await signIn(user);
    const other = await signIn(user);
    failAccountWrite = 'UPDATE Users SET password_hash';
    assert.equal((await change(user, caller)).status, 500);
    assert.equal((await me(caller)).status, 200);
    assert.equal((await me(other)).status, 200);
    failSessionSave = true;
    const changed = await change(user, caller);
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.body, { session: 'reauthenticate' });
    assert.match(changed.setCookie[0], /^njit\.sid=;.*Expires=Thu, 01 Jan 1970/);
    assert.equal((await me(caller)).status, 401);
    assert.equal((await me(other)).status, 401);
    assert.equal((await login(user)).status, 401);
    await signIn(user, replacement);
  });

  await t.test('competing changes and deletion cannot apply after the credential snapshot changes', async () => {
    await restartAuth();
    for (const [label, delayedChange, winningChange] of [
      ['two_changes', true, true], ['delete_loses', false, true], ['delete_wins', true, false],
    ]) {
      const user = await seed(label);
      const delayedCookie = await signIn(user);
      const winnerCookie = await signIn(user);
      const current = beforeWrite = holdNext();
      const delayed = (delayedChange ? change : remove)(user, delayedCookie);
      let winner;
      try {
        await Promise.race([current.entered.promise, delayed.then(() => assert.fail('Delayed request bypassed the credential lock'))]);
        winner = await (winningChange ? change : remove)(user, winnerCookie);
        assert.equal(winner.status, winningChange ? 200 : 204);
      } finally { current.release.resolve(); }
      const revoked = await delayed;
      assert.equal(revoked.status, 401);
      assert.deepEqual(revoked.setCookie, []);
      assert.equal((await login(user)).status, 401);
      if (winningChange) assert.equal((await me(winner.cookie)).status, 200);
      else assert.equal((await login(user, replacement)).status, 401);
    }
  });

  await t.test('a login that read an old hash cannot create an authorized session after password change', async () => {
    await restartAuth();
    const user = await seed('racing_login');
    const caller = await signIn(user);
    const current = afterLoginRead = holdNext();
    const delayed = login(user);
    try {
      await Promise.race([current.entered.promise, delayed.then(() => assert.fail('Login bypassed the credential snapshot'))]);
      const changed = await change(user, caller);
      assert.equal(changed.status, 200);
      assert.equal((await me(changed.cookie)).status, 200);
    } finally { current.release.resolve(); }
    const stale = await delayed;
    assert.equal((await me(stale.cookie)).status, 401);
  });

  await t.test('deletion before verification cascades through target data under the restricted role', async () => {
    const user = await seed('delete_target', false);
    const other = await seed('surviving_user');
    const callerLogin = await login(user);
    assert.equal(callerLogin.body.user.email_verification_required, true);
    const caller = callerLogin.cookie;
    const device = (await login(user)).cookie;
    const unaffected = await signIn(other);
    await root.query("INSERT INTO Courses (id, subject, course_number, title) VALUES (1, 'CS', '100', 'Shared course')");
    await root.query("INSERT INTO Sections (id, subject, term, crn, course_id) VALUES (1, 'CS', '202710', '12345', 1)");
    for (const fixture of [user, other]) {
      await root.execute('INSERT INTO Watchlists (user_id, section_id, notifications_enabled) VALUES (?, 1, TRUE)', [fixture.id]);
      await root.execute(`INSERT INTO EmailVerificationTokens (user_id, email, token_hash, issued_at, expires_at)
        VALUES (?, ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6) + INTERVAL 1 HOUR)`, [fixture.id, fixture.email, randomBytes(32)]);
      for (const type of ['course_availability', 'verification']) {
        await root.execute(`INSERT INTO EmailOutbox (user_id, email_type, dedupe_key, payload, available_at, expires_at)
          VALUES (?, ?, ?, '{}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6) + INTERVAL 1 HOUR)`, [fixture.id, type, randomBytes(32)]);
      }
    }
    assert.equal((await remove(user, caller, 'incorrect')).status, 400);
    assert.equal((await me(caller)).status, 200);
    failAccountWrite = 'DELETE FROM Users';
    assert.equal((await remove(user, caller)).status, 500);
    assert.equal((await me(caller)).status, 200);
    const [[{ total }]] = await root.execute('SELECT COUNT(*) AS total FROM EmailOutbox WHERE user_id = ?', [user.id]);
    assert.equal(total, 2);
    const deleted = await remove(user, caller);
    assert.equal(deleted.status, 204);
    assert.match(deleted.setCookie[0], /^njit\.sid=;.*Expires=Thu, 01 Jan 1970/);
    assert.equal(await session(caller), undefined);
    assert.equal((await me(device)).status, 401);
    assert.equal(await session(device), undefined);
    assert.equal((await me(unaffected)).status, 200);
    assert.equal((await login(user)).status, 401);
    assert.equal((await remove(user, caller)).status, 401);
    for (const [table, column, expected] of [
      ['Users', 'id', [other.id]], ['Watchlists', 'user_id', [other.id]],
      ['EmailVerificationTokens', 'user_id', [other.id]], ['EmailOutbox', 'user_id', [other.id, other.id]],
      ['Courses', 'id', [1]], ['Sections', 'id', [1]],
    ]) {
      const [rows] = await root.query(`SELECT ${column} FROM ${table} ORDER BY ${column}`);
      assert.deepEqual(rows.map(row => row[column]).filter(id => table !== 'Users' || [user.id, other.id].includes(id)), expected);
    }
  });

  await t.test('both actions share account and IP rate limits without revoking valid sessions', async () => {
    await restartAuth();
    const user = await seed('rate_limit');
    const first = await signIn(user);
    const second = await signIn(user);
    for (let i = 0; i < 5; i++) assert.equal((await remove(user, first, 'wrong')).status, 400);
    const limitedAccount = await change(user, second);
    assert.equal(limitedAccount.status, 429);
    assert.ok(Number(limitedAccount.retryAfter) > 0);
    for (let i = 6; i < 20; i++) {
      assert.equal((await request('auth/delete-account', { body: { currentPassword: 'wrong' } })).status, 401);
    }
    const limitedIp = await request('auth/change-password', { body: {} });
    assert.equal(limitedIp.status, 429);
    assert.ok(Number(limitedIp.retryAfter) > 0);
    assert.equal((await me(first)).status, 200);
    assert.equal((await me(second)).status, 200);
  });
});
