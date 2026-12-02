const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const mysql = require('mysql2/promise');
const pool = require('../src/db');
const withTransaction = require('../src/db-transaction');
const { issueVerification } = require('../src/email-verification');
const { readVerificationKey, digestVerificationToken } = require('../src/verification-token');
const createSync = require('../src/department-sync');

async function mailpit(path) {
  const response = await fetch(`http://mailpit:8025/api/v1/${path}`, { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  return response.json();
}

async function waitForAcceptance(count) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const [[state]] = await pool.query("SELECT COUNT(*) AS total FROM EmailOutbox WHERE status = 'accepted' AND payload IS NULL AND finished_at IS NOT NULL");
    if (state.total === count) return (await mailpit('messages')).messages;
    await delay(100);
  }
  assert.fail('Timed out waiting for SMTP acceptance and outbox scrubbing');
}

async function main() {
  const origin = 'http://localhost:8080';
  const key = readVerificationKey();
  const verificationRecipient = 'verify-worker@example.invalid';
  const courseRecipient = 'course-worker@example.invalid';
  if (process.argv[2] === 'queue-retry') {
    const [[user]] = await pool.execute('SELECT id FROM Users WHERE email = ?', [verificationRecipient]);
    await withTransaction(pool, connection => issueVerification(connection, key, user.id, verificationRecipient));
    return;
  }
  if (process.argv[2] === 'check-retry') {
    const inbox = await waitForAcceptance(4);
    assert.ok(inbox.some(message => message.Subject === 'Verify your NJIT Course Checker email'));
    const [[retried]] = await pool.query("SELECT attempt_count FROM EmailOutbox WHERE email_type = 'verification' ORDER BY id DESC LIMIT 1");
    assert.equal(retried.attempt_count, 2);
    console.log('PASS standalone worker recovered its SMTP retry after a process restart');
    return;
  }
  const [verify] = await pool.execute("INSERT INTO Users (username, email, password_hash) VALUES ('worker_verify', ?, 'fixture')", [verificationRecipient]);
  const [watcher] = await pool.execute("INSERT INTO Users (username, email, password_hash, email_verified) VALUES ('worker_watch', ?, 'fixture', TRUE)", [courseRecipient]);
  await withTransaction(pool, connection => issueVerification(connection, key, verify.insertId, verificationRecipient));

  const route = createSync(pool, 'fixture', true).stack.find(layer => layer.route?.methods.post).route.stack.at(-1).handle;
  async function observe(status, enrolled) {
    const snapshot = { subject: 'CS', term: '202710', sections: [ { course: 'CS 100', title: 'Intro <topics> & logic',
      crn: '01234', section: '001', status, max_enrollment: 30, current_enrollment: enrolled } ] };
    await route({ body: snapshot }, { json() {} }, error => { throw error; });
  }
  await observe('CLOSED', 30);
  const [[section]] = await pool.execute('SELECT id FROM Sections WHERE crn = ?', ['01234']);
  await pool.execute('INSERT INTO Watchlists (user_id, section_id, notifications_enabled) VALUES (?, ?, TRUE)',
    [watcher.insertId, section.id]);
  await observe('OPEN', 28);
  await waitForAcceptance(2);
  await observe('CLOSED', 30);
  const inbox = await waitForAcceptance(3);
  assert.equal(inbox.length, 3);

  async function captured(subject, to) {
    const found = inbox.find(message => message.Subject === subject);
    assert.ok(found, 'the expected mail subject must be present');
    const message = await mailpit(`message/${encodeURIComponent(found.ID)}`);
    assert.deepEqual(message.To.map(recipient => recipient.Address), [to]);
    return message;
  }
  const verification = await captured('Verify your NJIT Course Checker email', verificationRecipient);
  const match = /http:\/\/localhost:8080\/verify-email#token=([A-Za-z0-9_-]{43})/.exec(verification.Text);
  assert.ok(match, 'the exact fragment URL appears in the plain-text email');
  assert.equal(verification.HTML.split(`href="${match[0]}"`).length - 1, 2);
  assert.ok(verification.HTML.includes(`>${match[0]}</a>`), 'the fallback URL is visible and copyable');
  const [[issuance]] = await pool.execute('SELECT token_hash FROM EmailVerificationTokens WHERE user_id = ?', [verify.insertId]);
  assert.ok(issuance.token_hash.equals(digestVerificationToken(match[1])), 'the mailed token matches the current issuance');
  for (const [action, status, enrolled, seats] of [['opened', 'Open', 28, 2], ['closed', 'Closed', 30, 0]]) {
    const message = await captured(`NJIT course section ${action}`, courseRecipient);
    const plainText = message.Text.replaceAll('\r\n', '\n');
    for (const line of ['Course: CS 100', 'Title: Intro <topics> & logic', 'Term: 202710', 'CRN: 01234', 'Section: 001',
      `Status: ${status}`, `At last check\nCapacity: 30\nEnrolled: ${enrolled}\nAvailable: ${seats}`, `${origin}/dashboard`,
      'Course availability may change']) assert.ok(plainText.includes(line), `missing course detail ${line}`);
    assert.ok(message.HTML.includes('Intro &lt;topics&gt; &amp; logic') && !message.HTML.includes('<topics>'));
    assert.ok(message.HTML.includes(`href="${origin}/dashboard"`));
    for (const field of [status, '001', '01234', 'At last check', 'Capacity', 'Enrolled', 'Available', String(seats)]) {
      assert.ok(message.HTML.includes(`>${field}<`), `missing HTML course detail ${field}`);
    }
  }

  const worker = await mysql.createConnection({ host: process.env.DB_HOST, database: process.env.DB_NAME,
    user: 'njit_email_worker', password: process.env.EMAIL_WORKER_DB_PASSWORD });
  try {
    await assert.rejects(worker.query('SELECT password_hash FROM Users LIMIT 0'), { code: 'ER_COLUMNACCESS_DENIED_ERROR' });
    await assert.rejects(worker.query('SELECT data FROM sessions LIMIT 0'), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
    await assert.rejects(worker.query('UPDATE Sections SET capacity = 1'), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
  } finally { await worker.end(); }
  console.log('PASS standalone worker sent verification, opening, and closing emails to Mailpit with the restricted database account');
}

main().catch(error => {
  console.error(error.code || error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
