const appReads = {
  Users: 'id, username, email, password_hash, email_verified, created_at',
  Courses: 'id, subject, course_number, title',
  Sections: 'id, subject, term, crn, section_number, capacity, enrolled, status, is_active, last_checked_at, course_id, status_revision',
  DepartmentSyncs: 'subject, term, last_synced_at',
  sessions: 'session_id, expires, data',
  Watchlists: 'id, user_id, section_id, course_number_label, created_at, notifications_enabled',
  EmailVerificationTokens: 'user_id, email, token_hash, issued_at, expires_at',
  EmailOutbox: 'id, user_id, email_type, dedupe_key, payload, status, attempt_count, available_at, expires_at, finished_at, last_error_code',
};

const tokenWrites = [
  "INSERT INTO EmailVerificationTokens (user_id, email, token_hash, issued_at, expires_at) VALUES (1, '', '', UTC_TIMESTAMP(), UTC_TIMESTAMP() + INTERVAL 1 HOUR)",
  "UPDATE EmailVerificationTokens SET email='', token_hash='', issued_at=UTC_TIMESTAMP(), expires_at=UTC_TIMESTAMP() + INTERVAL 1 HOUR WHERE user_id=0",
  'DELETE FROM EmailVerificationTokens WHERE user_id=0',
];
const appWrites = [
  "INSERT INTO Users (username, email, password_hash) VALUES ('', '', '')",
  "UPDATE Users SET password_hash='' WHERE id=0",
  'DELETE FROM Users WHERE id=0',
  "INSERT INTO sessions (session_id, expires, data) VALUES ('', 0, NULL)",
  "UPDATE sessions SET expires=0, data=NULL WHERE session_id=''",
  'DELETE FROM sessions WHERE expires=0',
  "INSERT INTO Courses (subject, course_number, title) VALUES ('', '', '') ON DUPLICATE KEY UPDATE title=VALUES(title)",
  `INSERT INTO Sections (subject, term, crn, section_number, capacity, enrolled, status, course_id, last_checked_at, is_active)
    VALUES ('', '', '', NULL, NULL, NULL, 'OPEN', NULL, NULL, TRUE)
    ON DUPLICATE KEY UPDATE section_number=DEFAULT, capacity=DEFAULT, enrolled=DEFAULT, status=DEFAULT,
      course_id=DEFAULT, last_checked_at=DEFAULT, is_active=DEFAULT, status_revision=status_revision+1`,
  "INSERT INTO DepartmentSyncs (subject, term, last_synced_at) VALUES ('', '', NULL) ON DUPLICATE KEY UPDATE last_synced_at=VALUES(last_synced_at)",
  'INSERT INTO Watchlists (user_id, section_id) VALUES (1, 1)',
  'UPDATE Watchlists SET notifications_enabled=FALSE WHERE id=0',
  'DELETE FROM Watchlists WHERE id=0',
  "UPDATE EmailOutbox SET status='cancelled', payload=NULL, finished_at=UTC_TIMESTAMP(), last_error_code=NULL WHERE id=0",
];
const enabledWrites = [
  "UPDATE Users SET email='', email_verified=TRUE WHERE id=0",
  ...tokenWrites,
  `INSERT INTO EmailOutbox (user_id, email_type, dedupe_key, payload, available_at, expires_at)
    VALUES (1, 'verification', '', '{}', UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
];
const workerReads = {
  EmailOutbox: appReads.EmailOutbox.replace(', last_error_code', ''),
  EmailVerificationTokens: 'user_id, email, token_hash, expires_at',
  Users: 'id, email, email_verified',
  Watchlists: 'id, user_id, section_id, course_number_label, notifications_enabled',
  Sections: appReads.Sections.replace(', last_checked_at', ''),
  Courses: appReads.Courses,
};
const workerWrites = [
  `UPDATE EmailOutbox SET status='failed', payload=NULL, finished_at=UTC_TIMESTAMP(),
    last_error_code=NULL, attempt_count=0, available_at=UTC_TIMESTAMP() WHERE id=0`,
  'DELETE FROM EmailOutbox WHERE id=0',
  'DELETE FROM EmailVerificationTokens WHERE user_id=0',
];
const migrationConstraints = {
  Watchlists: { checks: ['chk_watchlist_notifications'], foreignKey: 'fk_watchlist_user' },
  EmailVerificationTokens: {
    checks: ['chk_email_verification_expiry'],
    foreignKey: 'fk_email_verification_user',
  },
  EmailOutbox: {
    checks: ['chk_email_outbox_attempts', 'chk_email_outbox_schedule', 'chk_email_outbox_state'],
    foreignKey: 'fk_email_outbox_user',
  },
};

class DatabaseReadinessError extends Error {}

function readinessError(target, error) {
  if (error instanceof DatabaseReadinessError) return error;
  const code = error?.code;
  if (['ER_NO_SUCH_TABLE', 'ER_BAD_TABLE_ERROR', 'ER_BAD_FIELD_ERROR', 'ER_BAD_DB_ERROR'].includes(code)) {
    return new DatabaseReadinessError(`Missing required database schema for ${target}. Check the configured database and applied migrations, including email migration 06.`);
  }
  if (['ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR',
    'ER_COLUMNACCESS_DENIED_ERROR', 'ER_SPECIFIC_ACCESS_DENIED_ERROR'].includes(code)) {
    return new DatabaseReadinessError(`Database access denied for ${target}. Check the configured credentials and documented account grants.`);
  }
  return new DatabaseReadinessError(`Unable to validate database access for ${target}. Check MariaDB connectivity, TLS and the configured schema.`);
}

async function validateAccess(execute, reads, writes) {
  for (const [table, columns] of Object.entries(reads)) {
    try { await execute(`SELECT ${columns} FROM ${table} LIMIT 0`); }
    catch (error) { throw readinessError(`SELECT on ${table}`, error); }
  }
  for (const statement of writes) {
    const [, action, table] = /^(INSERT INTO|UPDATE|DELETE FROM) (\w+)/.exec(statement);
    // EXPLAIN resolves privileges and columns without running DML, even on populated databases.
    try { await execute(`EXPLAIN ${statement}`); }
    catch (error) { throw readinessError(`${action} ${table}`, error); }
  }
}

async function validateMigrationConstraints(execute, foldTableNames) {
  for (const [table, { checks, foreignKey }] of Object.entries(migrationConstraints)) {
    // MariaDB 10.11 can hide TABLE_CONSTRAINTS rows from table-scoped accounts.
    // SHOW CREATE TABLE exposes these definitions with the existing app privileges.
    let definition;
    try {
      const [[row]] = await execute(`SHOW CREATE TABLE \`${table}\``);
      definition = row?.['Create Table'];
    } catch (error) {
      throw readinessError(`SHOW CREATE TABLE on ${table}`, error);
    }
    if (typeof definition !== 'string') {
      throw new DatabaseReadinessError(`Unable to inspect the definition of ${table}. Check the installed schema.`);
    }
    const constraints = new Map(Array.from(
      definition.matchAll(/^[ \t]*CONSTRAINT [\x60"]?(\w+)[\x60"]? (.+?),?$/gm), ([, name, clause]) => [name, clause]));
    for (const name of checks) {
      if (!constraints.get(name)?.startsWith('CHECK (')) {
        throw new DatabaseReadinessError(`Missing database constraint ${name} on ${table}. Check email migration 06.`);
      }
    }
    if (foreignKey) {
      // Unqualified REFERENCES denotes the current schema in MariaDB's output.
      const match = /^FOREIGN KEY \([\x60"]?user_id[\x60"]?\) REFERENCES [\x60"]?(\w+)[\x60"]? \([\x60"]?id[\x60"]?\) ON DELETE CASCADE(?: ON UPDATE (?:RESTRICT|NO ACTION))?$/
        .exec(constraints.get(foreignKey) ?? '');
      const parent = match?.[1];
      if (foldTableNames ? parent?.toLowerCase() !== 'users' : parent !== 'Users') {
        throw new DatabaseReadinessError(`Missing or incompatible database foreign key ${foreignKey} on ${table}. Check the installed schema and migrations.`);
      }
    }
  }
}

async function requireWritableDatabase(execute) {
  // MariaDB 12.3 returns a mode name for global read_only instead of a number.
  const [[{ writable, foldTableNames }]] = await execute(`SELECT
    (CAST(@@global.read_only AS CHAR) IN ('0', 'OFF') AND NOT @@session.tx_read_only) AS writable,
    @@lower_case_table_names <> 0 AS foldTableNames`);
  if (!writable) throw new DatabaseReadinessError('MariaDB is read-only. Configure the backend to use the writable database.');
  return foldTableNames;
}

async function validateRuntimeDatabase(pool) {
  const execute = sql => pool.query({ sql, timeout: 3000 });
  const { Users, sessions, Courses, Sections } = appReads;
  await validateAccess(execute, { Users, sessions, Courses, Sections }, []);
  await requireWritableDatabase(execute);
}

async function validateApplicationDatabase(pool, enabled) {
  const execute = sql => pool.query({ sql, timeout: 3000 });
  await validateAccess(execute, appReads, enabled ? [...appWrites, ...enabledWrites] : appWrites);
  try {
    const foldTableNames = await requireWritableDatabase(execute);
    const [[{ tables }]] = await execute(`SELECT COUNT(*) AS tables FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${Object.keys(appReads).map(name => `'${name}'`).join(', ')})
        AND ENGINE = 'InnoDB'`);
    if (Number(tables) !== Object.keys(appReads).length) {
      throw new DatabaseReadinessError('Required application tables must use InnoDB. Check the installed schema.');
    }

    const [keys] = await execute(`SELECT TABLE_NAME AS table_name, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS columns_key
      FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND NON_UNIQUE = 0
      GROUP BY TABLE_NAME, INDEX_NAME HAVING COUNT(SUB_PART) = 0`);
    const actual = new Set(keys.map(row => `${row.table_name}:${row.columns_key}`.toLowerCase()));
    for (const key of ['Users:username', 'Users:email', 'Courses:subject,course_number', 'Sections:term,crn',
      'DepartmentSyncs:subject,term', 'sessions:session_id', 'Watchlists:user_id,section_id',
      'EmailVerificationTokens:user_id', 'EmailOutbox:dedupe_key']) {
      if (!actual.has(key.toLowerCase())) {
        throw new DatabaseReadinessError(`Missing required unique key on ${key.replace(':', ' (')}). Check the installed schema and migrations.`);
      }
    }
    await validateMigrationConstraints(execute, foldTableNames);
  } catch (error) {
    throw readinessError('application schema metadata', error);
  }
}

async function validateWorkerDatabase(execute) {
  await validateAccess(execute, workerReads, workerWrites);
}

module.exports = { DatabaseReadinessError, validateApplicationDatabase, validateRuntimeDatabase, validateWorkerDatabase };
