const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { test } = require('node:test');
const mysql = require('mysql2/promise');
const {
  createStatements, schemaFingerprint, migration06, prepareSchema, existingGrants, grantApplicationPrivileges,
} = require('../../infrastructure/db-initializer/init-db.cjs');

const schemaPath = `${__dirname}/../../database/init/01-schema.sql`;
const legacyPath = `${__dirname}/fixtures/pre-email-schema.sql`;
const migrationPath = `${__dirname}/../../database/migrations/06-email-outbox.sql`;
const tables = ['Courses', 'DepartmentSyncs', 'EmailOutbox', 'EmailVerificationTokens', 'Sections', 'Users', 'Watchlists', 'sessions'];

test('the AWS initializer parser accepts the fresh email schema and rejects the incomplete table list', () => {
  const statements = createStatements('njit_course_checker', schemaPath);
  assert.equal(statements.length, tables.length);
  assert.throws(() => createStatements('njit_course_checker', legacyPath), /does not match the table allowlist/);
});

test('the AWS initializer adds the narrow Users grants and validates grouped column grants', async () => {
  const database = 'njit_course_checker';
  const verifier = '*' + 'A'.repeat(40);
  const user = '`njit_app`@`%`';
  const target = `ON \`${database}\`.\`Users\``;
  const grants = privileges => ({
    query: async () => [[
      [`GRANT USAGE ON *.* TO ${user} IDENTIFIED BY PASSWORD '${verifier}' REQUIRE SSL`],
      [`GRANT SELECT, INSERT, ${privileges} ${target} TO ${user}`],
    ]],
  });
  const { current, tlsRequired } = await existingGrants(grants('UPDATE (`email_verified`)'), database, verifier);
  assert.equal(tlsRequired, true);
  const statements = [];
  await grantApplicationPrivileges({ query: async sql => statements.push(sql) }, database, current);
  assert.deepEqual(statements.filter(sql => sql.includes(target)), [
    `GRANT DELETE, UPDATE (\`email\`, \`password_hash\`) ${target} TO 'njit_app'@'%'`,
  ]);
  for (const columns of ['`email`, `email_verified`, `password_hash`', '`password_hash`, `email_verified`, `email`']) {
    const { current } = await existingGrants(grants(`UPDATE (${columns}), DELETE`), database, verifier);
    const statements = [];
    await grantApplicationPrivileges({ query: async sql => statements.push(sql) }, database, current);
    assert.equal(statements.some(sql => sql.includes(target)), false);
  }
  for (const unauthorized of ['UPDATE', 'UPDATE (`email_verified`, `username`)']) {
    await assert.rejects(existingGrants(grants(unauthorized), database, verifier), /outside its allowed table grants/);
  }
});

test('MariaDB email migration preserves existing rows and matches the fresh initializer schema', {
  skip: !process.env.TEST_DB_PORT && 'Set TEST_DB_PORT to a disposable MariaDB server only',
}, async t => {
  const config = {
    host: process.env.TEST_DB_HOST || '127.0.0.1', port: Number(process.env.TEST_DB_PORT),
    user: 'root', password: process.env.TEST_DB_PASSWORD || 'test-only-password',
    rowsAsArray: true, multipleStatements: true,
  };
  const admin = await mysql.createConnection(config);
  const databases = [];
  const connections = [];
  t.after(async () => {
    try {
      await Promise.all(connections.map(connection => connection.end()));
      for (const database of databases) await admin.query(`DROP DATABASE ${database}`);
    } finally {
      await admin.end();
    }
  });
  const suffix = randomBytes(6).toString('hex');
  const freshName = `email_fresh_${suffix}`;
  const migratedName = `email_migrated_${suffix}`;
  await admin.query(`CREATE DATABASE ${freshName}`);
  databases.push(freshName);
  await admin.query(`CREATE DATABASE ${migratedName}`);
  databases.push(migratedName);
  const fresh = await mysql.createConnection({ ...config, database: freshName });
  connections.push(fresh);
  const migrated = await mysql.createConnection({ ...config, database: migratedName });
  connections.push(migrated);

  const creates = createStatements('njit_course_checker', schemaPath);
  const definitions = async (connection, names = tables) => Object.fromEntries(await Promise.all(names.map(async table => {
    const [[[ , sql]]] = await connection.query(`SHOW CREATE TABLE \`${table}\``);
    return [table, sql.replace(/(\n\) ENGINE=InnoDB) AUTO_INCREMENT=\d+/, '$1')];
  })));
  const stamp = async connection => (await connection.query(
    'SELECT SCHEMA_COMMENT FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()'))[0][0][0];

  await prepareSchema(fresh, creates);
  const freshStamp = await stamp(fresh);
  assert.match(freshStamp, /^njit-db-init:[0-9a-f]{64}$/);
  await prepareSchema(fresh, creates);
  assert.equal(await stamp(fresh), freshStamp);

  const legacy = (await readFile(legacyPath, 'utf8')).replace('USE njit_course_checker;', `USE ${migratedName};`);
  await migrated.query(legacy);
  await migrated.query(`INSERT INTO Users(id,username,email,password_hash,email_verified) VALUES
      (4,'verified','verified@example.invalid','fixture-hash',TRUE),
      (5,'unverified','unverified@example.invalid','fixture-hash',FALSE);
    INSERT INTO Courses(id,subject,course_number,title) VALUES (11,'CS','100','Fixture course');
    INSERT INTO Sections(id,subject,term,crn,status,is_active,last_checked_at,course_id) VALUES
      (7,'CS','202710','12000','CLOSED',FALSE,'2000-01-01',11);
    INSERT INTO Watchlists(id,user_id,section_id,course_number_label) VALUES(9,4,7,'CS 100');
    INSERT INTO DepartmentSyncs VALUES ('CS','202710','2000-01-01');
    INSERT INTO sessions VALUES ('fixture',1234,'{}')`);
  const legacyRows = async () => Promise.all([
    'SELECT * FROM Users ORDER BY id',
    'SELECT * FROM Courses',
    'SELECT id,subject,term,crn,status,is_active,last_checked_at,course_id FROM Sections',
    'SELECT id,user_id,section_id,course_number_label,created_at FROM Watchlists',
    'SELECT * FROM DepartmentSyncs',
    'SELECT * FROM sessions',
  ].map(async sql => (await migrated.query(sql))[0]));
  const before = await legacyRows();
  await assert.rejects(prepareSchema(migrated, creates), /incomplete, unrecognized, or changed/);
  await migrated.query(await readFile(migrationPath, 'utf8'));
  assert.deepEqual(await legacyRows(), before);
  assert.deepEqual((await migrated.query('SELECT status_revision FROM Sections'))[0], [[0]]);
  assert.deepEqual((await migrated.query('SELECT notifications_enabled FROM Watchlists'))[0], [[0]]);
  await migrated.query('INSERT INTO Watchlists(user_id,section_id) VALUES (5,7)');
  assert.deepEqual((await migrated.query('SELECT notifications_enabled FROM Watchlists ORDER BY id'))[0], [[0], [0]]);
  await assert.rejects(migrated.query('UPDATE Watchlists SET notifications_enabled=2 WHERE id=9'), /chk_watchlist_notifications/);
  assert.deepEqual(await definitions(migrated), await definitions(fresh));

  await t.test('explicit migration rejects drift and resumes compatible partial DDL', async () => {
    const migration = migration06(creates, migrationPath, legacyPath);
    const name = `email_partial_${suffix}`;
    await admin.query(`CREATE DATABASE ${name}`);
    databases.push(name);
    const partial = await mysql.createConnection({ ...config, database: name });
    connections.push(partial);
    await assert.rejects(prepareSchema(partial, creates, migration), /Unexpected definition/);
    for (const sql of migration.baseline) await partial.query(sql);
    const [legacyTables] = await partial.query('SHOW FULL TABLES');
    const legacyStamp = schemaFingerprint(migration.baseline, await definitions(partial, legacyTables.map(([table]) => table)));
    await partial.query('ALTER DATABASE COMMENT = ?', ['njit-db-init:' + '0'.repeat(64)]);
    await assert.rejects(prepareSchema(partial, creates, migration), /Unexpected stored schema fingerprint/);
    await partial.query('ALTER DATABASE COMMENT = ?', [legacyStamp]);

    await partial.query(migration.statements.Watchlists);
    await partial.query('ALTER TABLE Sections ADD COLUMN status_revision INT UNSIGNED NOT NULL DEFAULT 0');
    await assert.rejects(prepareSchema(partial, creates, migration), /Unexpected definition for Sections/);
    assert.equal(await stamp(partial), legacyStamp);
    await partial.query('ALTER TABLE Sections DROP COLUMN status_revision');

    const interrupted = { query(sql, ...params) {
      if (sql === migration.statements.EmailOutbox) throw Object.assign(new Error(), { code: 'ER_LOCK_WAIT_TIMEOUT' });
      return partial.query(sql, ...params);
    } };
    await assert.rejects(prepareSchema(interrupted, creates, migration), /failed on EmailOutbox \(ER_LOCK_WAIT_TIMEOUT\)/);
    await partial.query('SELECT status_revision FROM Sections LIMIT 0');
    await partial.query('SELECT token_hash FROM EmailVerificationTokens LIMIT 0');
    assert.equal(await stamp(partial), legacyStamp);

    await prepareSchema(partial, creates, migration);
    assert.equal(await stamp(partial), freshStamp);
    assert.deepEqual(await definitions(partial), await definitions(fresh));
    await prepareSchema(partial, creates, migration);
    assert.equal(await stamp(partial), freshStamp);
  });

  await t.test('the initializer rejects unstamped and drifted schemas, and accepts a matching fingerprint', async () => {
    await assert.rejects(prepareSchema(migrated, creates), /incomplete, unrecognized, or changed/);
    assert.equal(await stamp(migrated), '');
    // Stamp only this disposable schema after comparing it with a fresh initialization.
    await migrated.query('ALTER DATABASE COMMENT = ?', [freshStamp]);
    await prepareSchema(migrated, creates);
    await fresh.query('CREATE TABLE Unexpected (id INT PRIMARY KEY) ENGINE=InnoDB');
    await assert.rejects(prepareSchema(fresh, creates), /incomplete, unrecognized, or changed/);
    await fresh.query('DROP TABLE Unexpected');
    await fresh.query('ALTER TABLE EmailOutbox ADD COLUMN unexpected INT');
    await assert.rejects(prepareSchema(fresh, creates), /incomplete, unrecognized, or changed/);
    assert.equal(await stamp(fresh), freshStamp);
  });

  await t.test('verification token deadlines, user references, and one issuance per user are enforced', async () => {
    const insert = `INSERT INTO EmailVerificationTokens(user_id,email,token_hash,issued_at,expires_at)
      VALUES (?, 'verified@example.invalid', ?, '2030-01-01 00:00:00', ?)`;
    const tokenHash = Buffer.alloc(32, 1);
    const expires = '2030-01-01 01:00:00';
    await migrated.execute(insert, [4, tokenHash, expires]);
    await assert.rejects(migrated.execute(insert, [4, Buffer.alloc(32, 2), expires]), { code: 'ER_DUP_ENTRY' });
    await assert.rejects(migrated.execute(insert, [999, tokenHash, expires]), { code: 'ER_NO_REFERENCED_ROW_2' });
    await assert.rejects(migrated.execute(insert, [5, tokenHash, '2030-01-01 00:00:00']), /chk_email_verification_expiry/);
  });

  await t.test('email jobs enforce deduplication, scheduling, attempt and payload constraints', async () => {
    const insert = `INSERT INTO EmailOutbox(user_id,email_type,dedupe_key,payload,available_at,expires_at)
      VALUES (?, ?, ?, ?, '2030-01-01 00:00:00', ?)`;
    const key = Buffer.alloc(32, 1);
    const expires = '2030-01-01 01:00:00';
    await migrated.execute(insert, [4, 'verification', key, '{"sealed":"fixture"}', expires]);
    await assert.rejects(migrated.execute(insert, [4, 'verification', key, '{}', expires]), { code: 'ER_DUP_ENTRY' });
    await assert.rejects(migrated.execute(insert, [999, 'verification', Buffer.alloc(32, 2), '{}', expires]),
      { code: 'ER_NO_REFERENCED_ROW_2' });
    await assert.rejects(migrated.execute(insert, [4, 'verification', Buffer.alloc(32, 2), '[]', expires]), /chk_email_outbox_state/);
    await assert.rejects(migrated.execute(insert, [4, 'verification', Buffer.alloc(32, 2), '{}', '2029-12-31']), /chk_email_outbox_schedule/);
    assert.deepEqual((await migrated.query('SELECT status,attempt_count,finished_at,last_error_code FROM EmailOutbox'))[0],
      [['pending', 0, null, null]]);
    await assert.rejects(migrated.query('UPDATE EmailOutbox SET attempt_count=4'), /chk_email_outbox_attempts/);
    await assert.rejects(migrated.query("UPDATE EmailOutbox SET status='processing'"), /Data truncated/);
    await assert.rejects(migrated.query('UPDATE EmailOutbox SET payload=NULL'), /chk_email_outbox_state/);
    await assert.rejects(migrated.query('UPDATE EmailOutbox SET finished_at=available_at'), /chk_email_outbox_state/);
    await assert.rejects(migrated.query("UPDATE EmailOutbox SET status='accepted', finished_at=available_at"), /chk_email_outbox_state/);
    await assert.rejects(migrated.query("UPDATE EmailOutbox SET status='accepted', payload=NULL"), /chk_email_outbox_state/);
    await migrated.query("UPDATE EmailOutbox SET status='accepted', payload=NULL, finished_at=available_at, attempt_count=1");

    for (const [index, status] of ['failed', 'cancelled'].entries()) {
      const courseKey = Buffer.alloc(32, index + 2);
      await migrated.execute(insert, [4, 'course_availability', courseKey, '{"section_id":7}', expires]);
      await migrated.execute(`UPDATE EmailOutbox SET status=?, payload=NULL, finished_at=available_at,
        last_error_code=? WHERE dedupe_key=?`, [status, 'FIXTURE', courseKey]);
    }
    assert.deepEqual((await migrated.query('SELECT status,payload FROM EmailOutbox ORDER BY id'))[0],
      [['accepted', null], ['failed', null], ['cancelled', null]]);

    await migrated.query('DELETE FROM Users WHERE id=4');
    for (const table of ['EmailOutbox', 'EmailVerificationTokens', 'Watchlists']) {
      assert.deepEqual((await migrated.query(`SELECT user_id FROM ${table} WHERE user_id=4`))[0], []);
    }
    assert.deepEqual((await migrated.query('SELECT id FROM Sections'))[0], [[7]]);
    assert.deepEqual((await migrated.query('SELECT user_id FROM Watchlists'))[0], [[5]]);
  });
});
