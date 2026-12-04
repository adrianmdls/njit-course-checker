const { createHash, timingSafeEqual } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { isIP } = require('node:net');
const { join } = require('node:path');

const APP_USER = 'njit_app';
const WORKER_USER = 'njit_email_worker';
const GRANTS = {
  Users: ['SELECT', 'INSERT', 'DELETE', 'UPDATE (`email`)', 'UPDATE (`email_verified`)', 'UPDATE (`password_hash`)'],
  Courses: ['SELECT', 'INSERT', 'UPDATE'],
  Sections: ['SELECT', 'INSERT', 'UPDATE'],
  DepartmentSyncs: ['SELECT', 'INSERT', 'UPDATE'],
  sessions: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  Watchlists: ['SELECT', 'INSERT', 'DELETE', 'UPDATE (`notifications_enabled`)'],
  EmailVerificationTokens: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  EmailOutbox: ['SELECT', 'INSERT', 'UPDATE'],
};
const SCHEMA_TABLES = new Set(Object.keys(GRANTS));

class InitializationError extends Error {}

function credentials(name) {
  const raw = process.env[name];
  delete process.env[name];
  let secret;
  try {
    secret = JSON.parse(raw);
  } catch {
    throw new InitializationError(`Missing or invalid injected ${name} JSON.`);
  }
  const { username, password } = secret ?? {};
  if (![username, password].every(value => typeof value === 'string' && value.trim())) {
    throw new InitializationError(`${name} requires a username and password.`);
  }
  return { user: username, password };
}

function sqlStatements(path) {
  return readFileSync(path, 'utf8')
    .replace(/^\s*--[^\r\n]*/gm, '').split(';').map(sql => sql.trim()).filter(Boolean);
}

function createStatements(database, schemaPath = join(__dirname, '01-schema.sql')) {
  const [use, ...statements] = sqlStatements(schemaPath);
  if (!/^[a-z_]+$/.test(database) || use !== `USE ${database}`) {
    throw new InitializationError('DB_NAME must match the packaged schema.');
  }
  const tables = new Set();
  const creates = statements.map(sql => {
    const table = /^CREATE TABLE IF NOT EXISTS ([A-Za-z]+) \([\s\S]+\) ENGINE=InnoDB$/.exec(sql)?.[1];
    if (!table || !SCHEMA_TABLES.has(table) || tables.has(table)) {
      throw new InitializationError('Unexpected statement in 01-schema.sql.');
    }
    tables.add(table);
    // Reject a concurrent external CREATE if a table appears after the preflight.
    return sql.replace('CREATE TABLE IF NOT EXISTS ', 'CREATE TABLE ');
  });
  if (tables.size !== SCHEMA_TABLES.size) {
    throw new InitializationError('The packaged schema does not match the table allowlist.');
  }
  return creates;
}

async function tableDefinition(connection, table) {
  const [[[ , definition]]] = await connection.query(`SHOW CREATE TABLE \`${table}\``);
  // The next ID changes with inserts and is outside the schema fingerprint.
  return definition.replace(/(\n\) ENGINE=InnoDB) AUTO_INCREMENT=\d+/, '$1');
}

function schemaFingerprint(creates, definitions) {
  const digest = createHash('sha256').update(creates.join(';\n'));
  for (const table of Object.keys(definitions).sort()) {
    digest.update('\0' + definitions[table]);
  }
  return `njit-db-init:${digest.digest('hex')}`;
}

async function schemaState(connection) {
  const [[[stamp, charset, collation]]] = await connection.query(`SELECT SCHEMA_COMMENT,
    DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()`);
  const [tables] = await connection.query('SHOW FULL TABLES');
  const [[[unexpectedObjects]]] = await connection.query(
    `SELECT EXISTS (SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE())
         OR EXISTS (SELECT 1 FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE())
         OR EXISTS (SELECT 1 FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE())`);
  if (unexpectedObjects) {
    throw new InitializationError('Unexpected triggers, routines, or events in the application database.');
  }

  if (tables.some(([name, type]) => !SCHEMA_TABLES.has(name) || type !== 'BASE TABLE')) {
    throw new InitializationError('The application schema is incomplete, unrecognized, or changed. Review it before retrying.');
  }
  const definitions = {};
  for (const [name] of tables) definitions[name] = await tableDefinition(connection, name);
  return { stamp, charset, collation, definitions };
}

function currentDefinitions({ charset, collation }) {
  const definitions = Object.fromEntries(sqlStatements(join(__dirname, 'schema-reference.sql')).map(sql => {
    const [, table] = /^CREATE TABLE `([A-Za-z]+)`/.exec(sql);
    return [table, `${sql} DEFAULT CHARSET=${charset} COLLATE=${collation}`];
  }));
  if ([...SCHEMA_TABLES].some(table => !definitions[table]) || Object.keys(definitions).length !== SCHEMA_TABLES.size) {
    throw new InitializationError('The packaged schema reference does not match the table allowlist.');
  }
  return definitions;
}

function baselineDefinition(table, definition) {
  // Project the two additive ALTERs back to their Milestone 2 definitions in memory.
  if (table === 'Sections') return definition.replace(/^  `status_revision` [^\n]+\n/m, '');
  if (table === 'Watchlists') {
    return definition.replace(/^  `notifications_enabled` [^\n]+\n/m, '')
      .replace(/,\n  CONSTRAINT `chk_watchlist_notifications` [^\n]+/, '');
  }
  if (table === 'EmailVerificationTokens' || table === 'EmailOutbox') return undefined;
  return definition;
}

function matchesDefinition(actual, expected, { charset, collation }) {
  // SHOW CREATE can elide a column's explicit charset and collation when they match the table defaults.
  const inherited = new RegExp(`^(  \x60[a-z_]+\x60 (?:varchar\\(\\d+\\)|longtext|mediumtext)) CHARACTER SET ${charset} COLLATE ${collation}(?= )`, 'gm');
  return actual?.replace(inherited, '$1') === expected?.replace(inherited, '$1');
}

function migration06(creates, path = join(__dirname, '06-email-outbox.sql'),
  baselinePath = join(__dirname, 'pre-email-schema.sql')) {
  const [sections, watches, tokens, outbox, extra] = sqlStatements(path);
  if (extra || !/^ALTER TABLE Sections\s+ADD COLUMN status_revision BIGINT UNSIGNED NOT NULL DEFAULT 0$/.test(sections) ||
      !/^ALTER TABLE Watchlists\s+ADD COLUMN notifications_enabled BOOLEAN NOT NULL DEFAULT FALSE,\s+ADD CONSTRAINT chk_watchlist_notifications CHECK \(notifications_enabled IN \(0, 1\)\)$/.test(watches) ||
      !tokens?.startsWith('CREATE TABLE EmailVerificationTokens (') || !creates.includes(tokens) ||
      !outbox?.startsWith('CREATE TABLE EmailOutbox (') || !creates.includes(outbox)) {
    throw new InitializationError('Packaged migration 06 does not match the expected additive DDL.');
  }
  const [, ...baseline] = sqlStatements(baselinePath);
  return {
    baseline: baseline.map(sql => sql.replace('CREATE TABLE IF NOT EXISTS ', 'CREATE TABLE ')),
    statements: { Sections: sections, Watchlists: watches, EmailVerificationTokens: tokens, EmailOutbox: outbox },
  };
}

async function applyMigration06(connection, state, expected, creates, migration) {
  const pending = [];
  const baseline = {};
  for (const table of SCHEMA_TABLES) {
    const actual = state.definitions[table];
    const after = expected[table];
    const before = baselineDefinition(table, after);
    if (!matchesDefinition(actual, after, state)) {
      if (!migration.statements[table] || !matchesDefinition(actual, before, state)) {
        throw new InitializationError(`Unexpected definition for ${table}. Review the schema before migration 06.`);
      }
      pending.push(table);
    }
    if (before !== undefined) baseline[table] = baselineDefinition(table, actual);
  }
  const legacyStamp = schemaFingerprint(migration.baseline, baseline);
  const alreadyStamped = pending.length === 0 && state.stamp === schemaFingerprint(creates, state.definitions);
  if (state.stamp && state.stamp !== legacyStamp && !alreadyStamped) {
    throw new InitializationError('Unexpected stored schema fingerprint. Review it before migration 06.');
  }

  for (const [table, statement] of Object.entries(migration.statements)) {
    if (!pending.includes(table)) continue;
    try {
      await connection.query(statement);
    } catch (error) {
      const code = /^[A-Z][A-Z0-9_]*$/.test(error.code) ? ` (${error.code})` : '';
      throw new InitializationError(`Migration 06 failed on ${table}${code}. Inspect the committed schema before retrying.`);
    }
    if (!matchesDefinition(await tableDefinition(connection, table), expected[table], state)) {
      throw new InitializationError(`Migration 06 produced an unexpected definition for ${table}. Review it before retrying.`);
    }
  }
}

async function prepareSchema(connection, creates, migration) {
  const state = await schemaState(connection);
  const expected = currentDefinitions(state);
  const fresh = Object.keys(state.definitions).length === 0 && !state.stamp;
  if (migration) {
    await applyMigration06(connection, state, expected, creates, migration);
  } else if (fresh) {
    for (const sql of creates) await connection.query(sql);
  }

  const result = migration || fresh ? await schemaState(connection) : state;
  if (result.stamp !== state.stamp || [...SCHEMA_TABLES].some(table =>
    !matchesDefinition(result.definitions[table], expected[table], result))) {
    throw new InitializationError('The application schema is incomplete, unrecognized, or changed. Review it before retrying.');
  }
  const fingerprint = schemaFingerprint(creates, result.definitions);
  if (result.stamp === fingerprint) return;
  if (!migration && !fresh) {
    throw new InitializationError('The application schema is incomplete, unrecognized, or changed. Review it before retrying.');
  }
  await connection.query('ALTER DATABASE COMMENT = ?', [fingerprint]);
}

function splitPrivileges(list) {
  return list.split(/, (?=[A-Z])/).flatMap(privilege => {
    const match = /^(SELECT|UPDATE) \(([a-z_`, ]+)\)$/.exec(privilege);
    return match ? match[2].split(', ').map(column => `${match[1]} (\`${column.replace(/^\x60([a-z_]+)\x60$/, '$1')}\`)`) : [privilege];
  });
}

function workerGrants(database, path = join(__dirname, 'email-worker-grants.sql')) {
  const grants = {};
  for (const statement of sqlStatements(path)) {
    const match = /^GRANT (.+) ON ([a-z_]+)\.([A-Za-z]+) TO 'njit_email_worker'@'%'$/
      .exec(statement.replace(/\s+/g, ' '));
    if (!match || match[2] !== database || !SCHEMA_TABLES.has(match[3]) || Object.hasOwn(grants, match[3])) {
      throw new InitializationError('Unexpected statement in email-worker-grants.sql.');
    }
    const split = splitPrivileges(match[1]);
    if (split.some(privilege => !/^(?:(?:SELECT|UPDATE) \(\`[a-z_]+\`\)|DELETE)$/.test(privilege))) {
      throw new InitializationError('Unexpected privilege in email-worker-grants.sql.');
    }
    grants[match[3]] = split;
  }
  if (Object.keys(grants).length !== 6) throw new InitializationError('Missing email worker table grants.');
  return grants;
}

async function existingGrants(connection, database, verifier, username = APP_USER, allowed = GRANTS) {
  const [[usage, ...grants]] = await connection.query(`SHOW GRANTS FOR '${username}'@'%'`);
  const account = /^GRANT USAGE ON \*\.\* TO \`([a-z_]+)\`@\`%\` IDENTIFIED BY PASSWORD '(\*[0-9A-F]{40})'( REQUIRE SSL)?$/.exec(usage?.[0]);
  if (account?.[1] !== username) throw new InitializationError(`Unexpected authentication, TLS settings, or global grants for ${username}.`);
  if (!timingSafeEqual(Buffer.from(account[2]), Buffer.from(verifier))) {
    throw new InitializationError(`The existing ${username} password differs from its configured secret.`);
  }

  const current = {};
  for (const [grant] of grants) {
    const match = /^GRANT (.+) ON \`([a-z_]+)\`\.\`([A-Za-z]+)\` TO \`([a-z_]+)\`@\`%\`$/.exec(grant);
    if (!match || match[2] !== database || !Object.hasOwn(allowed, match[3]) || match[4] !== username) {
      throw new InitializationError(`Unexpected grant or role for ${username}.`);
    }
    const privileges = splitPrivileges(match[1]);
    if (privileges.some(privilege => !allowed[match[3]].includes(privilege))) {
      throw new InitializationError(`The ${username} account has privileges outside its allowed table grants.`);
    }
    current[match[3]] = privileges;
  }
  return { tlsRequired: Boolean(account[3]), current };
}

async function grantApplicationPrivileges(connection, database, current, username = APP_USER, grants = GRANTS) {
  for (const [table, allowed] of Object.entries(grants)) {
    const missing = allowed.filter(privilege => !current[table]?.includes(privilege));
    const privileges = missing.filter(privilege => !privilege.includes(' ('));
    for (const action of ['SELECT', 'UPDATE']) {
      const prefix = `${action} (`;
      const columns = missing.filter(privilege => privilege.startsWith(prefix))
        .map(privilege => privilege.slice(prefix.length, -1));
      if (columns.length) privileges.push(`${action} (${columns.join(', ')})`);
    }
    if (privileges.length) {
      await connection.query(`GRANT ${privileges.join(', ')} ON \`${database}\`.\`${table}\` TO '${username}'@'%'`);
    }
  }
}

function passwordVerifier(password) {
  const firstHash = createHash('sha1').update(password).digest();
  return '*' + createHash('sha1').update(firstHash).digest('hex').toUpperCase();
}

async function inspectAccount(connection, database, { user, password }, allowed) {
  const verifier = passwordVerifier(password);
  const [hosts] = await connection.query('SELECT Host FROM mysql.user WHERE User = ?', [user]);
  if (hosts.some(([name]) => name !== '%')) throw new InitializationError(`Unexpected host account for ${user}.`);
  const grants = hosts.length ? await existingGrants(connection, database, verifier, user, allowed) : { current: {} };
  return { user, verifier, allowed, exists: Boolean(hosts.length), ...grants };
}

async function provisionAccount(connection, database, { user, verifier, allowed, exists, tlsRequired, current }) {
  const account = `'${user}'@'%'`;
  if (!exists) {
    await connection.query(`CREATE USER ${account} IDENTIFIED VIA mysql_native_password USING ? REQUIRE SSL`, [verifier]);
  } else if (!tlsRequired) {
    await connection.query(`ALTER USER ${account} REQUIRE SSL`);
  }
  await grantApplicationPrivileges(connection, database, current, user, allowed);
  const applied = await existingGrants(connection, database, verifier, user, allowed);
  if (!applied.tlsRequired || Object.entries(allowed).some(([table, privileges]) =>
    privileges.some(privilege => !applied.current[table]?.includes(privilege)))) {
    throw new InitializationError(`Incomplete grants or TLS requirements for ${user}.`);
  }
}

async function verifyAccount(mysql, options, credentials, validate) {
  const login = await mysql.createConnection({ ...options, ...credentials, rowsAsArray: false });
  try {
    const [[row]] = await login.query('SELECT CURRENT_USER() AS account');
    const [[cipher]] = await login.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
    if (row.account !== `${credentials.user}@%` || !cipher?.Value) {
      throw new InitializationError(`Unexpected account or TLS session for ${credentials.user}.`);
    }
    try {
      await validate(login);
    } catch {
      throw new InitializationError(`Runtime readiness checks failed for ${credentials.user}.`);
    }
  } finally {
    login.destroy();
  }
}

async function initialize() {
  const mysql = require('mysql2/promise');
  const { validateApplicationDatabase, validateWorkerDatabase } = require('./db-readiness.js');
  const master = credentials('MASTER_DB_SECRET');
  const application = credentials('APP_DB_SECRET');
  if (application.user !== APP_USER || application.password.length < 32) {
    throw new InitializationError('APP_DB_SECRET requires username njit_app and at least 32 password characters.');
  }
  const worker = credentials('EMAIL_WORKER_DB_SECRET');
  if (worker.user !== WORKER_USER || !/^[a-fA-F0-9]{64}$/.test(worker.password) ||
      worker.password === application.password || worker.password === master.password) {
    throw new InitializationError('EMAIL_WORKER_DB_SECRET requires username njit_email_worker and a distinct 64-character hexadecimal password.');
  }
  const { DB_HOST: host, DB_PORT: port, DB_NAME: database, DB_INIT_MODE: mode = 'initialize' } = process.env;
  if (!host || isIP(host) || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host) ||
      !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new InitializationError('Set DB_HOST to the RDS DNS hostname and DB_PORT to its port.');
  }
  if (mode !== 'initialize' && mode !== 'migrate-06') {
    throw new InitializationError('DB_INIT_MODE must be initialize or migrate-06.');
  }
  const creates = createStatements(database);
  const migration = mode === 'migrate-06' ? migration06(creates) : undefined;
  const allowedWorkerGrants = workerGrants(database);
  const options = {
    host, port: Number(port), database, connectTimeout: 5000, rowsAsArray: true,
    ssl: { ca: readFileSync(join(__dirname, 'rds-ca.pem')), rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
  };

  const connection = await mysql.createConnection({ ...options, ...master });
  try {
    const [[[locked]]] = await connection.query('SELECT GET_LOCK(?, 5)', [`${database}:initialize`]);
    if (locked !== 1) throw new InitializationError('Could not acquire the database initialization lock.');
    const [publicGrants] = await connection.query('SHOW GRANTS FOR PUBLIC');
    if (publicGrants.length) throw new InitializationError('Review MariaDB PUBLIC grants before initialization.');
    const appAccount = await inspectAccount(connection, database, application, GRANTS);
    const workerAccount = await inspectAccount(connection, database, worker, allowedWorkerGrants);

    await prepareSchema(connection, creates, migration);
    await provisionAccount(connection, database, appAccount);
    await provisionAccount(connection, database, workerAccount);
    await verifyAccount(mysql, options, application, login => validateApplicationDatabase(login, true));
    await verifyAccount(mysql, options, worker, login =>
      validateWorkerDatabase(sql => login.query({ sql, timeout: 3000 })));
  } finally {
    connection.destroy();
  }
}

module.exports = {
  createStatements, schemaFingerprint, migration06, prepareSchema, existingGrants, grantApplicationPrivileges,
};

if (require.main === module) {
  setTimeout(() => {
    console.error('Database initialization timed out. Review the database before retrying.');
    process.exit(1);
  }, 60_000).unref();

  initialize().then(() => console.log('Database schema, account permissions, and TLS logins verified.')).catch(error => {
    // Driver messages may contain SQL and JSON parse errors can include secret contents.
    const code = /^[A-Z][A-Z0-9_]*$/.test(error.code) ? ` (${error.code})` : '';
    console.error(error instanceof InitializationError ? error.message : `Database initialization failed${code}.`);
    process.exitCode = 1;
  });
}
