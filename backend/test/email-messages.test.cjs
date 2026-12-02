const assert = require('node:assert/strict');
const { createHash, createSecretKey } = require('node:crypto');
const { test } = require('node:test');
const { prepareMessage } = require('../src/email-messages');
const { digestVerificationToken, encryptVerificationToken, verificationJobKey } = require('../src/verification-token');

const origin = 'https://course-checker.example.invalid';
const recipient = 'student@example.invalid';
const section = {
  email: recipient, course: 'CS 100', title: 'Intro to Computing',
  term: '202710', section_number: '001', crn: '01234', capacity: 30, enrolled: 28,
};

async function courseEmail(status, fields = {}, appOrigin = origin) {
  const payload = { watchlist_id: 1, section_id: 1, status_revision: '1', status,
    recipient_email_sha256: createHash('sha256').update(recipient).digest('hex') };
  const { message } = await prepareMessage(async () => [[{ ...section, ...fields }]],
    { user_id: 1, email_type: 'course_availability', payload: JSON.stringify(payload) }, { origin: appOrigin });
  assert.ok(message);
  return message;
}

for (const [status, action, heading, enrolled, available] of [
  ['OPEN', 'opened', 'A section just opened!', 28, 2],
  ['CLOSED', 'closed', 'A section just closed.', 32, 0],
]) {
  test(`course ${action} email includes course details, seat statistics and watchlist guidance`, async () => {
    const { to, subject, text, html } = await courseEmail(status, { enrolled });
    const statusLabel = status === 'OPEN' ? 'Open' : 'Closed';
    const footer = status === 'OPEN' ? 'Manage these alerts using the Notify switch on your watchlist.' :
      'This section may reopen. You’ll continue to receive alerts while Notify is enabled on your watchlist.';
    assert.equal(to, recipient);
    assert.equal(subject, `NJIT course section ${action}`);
    assert.ok(text.includes(heading) && html.includes(heading));
    assert.ok(text.includes('A section on your watchlist') && html.includes('A section on your watchlist'));
    assert.ok(text.includes(footer) && html.includes(footer));
    assert.match(text, /Term: 202710\nSection: 001\nCRN: 01234/);
    assert.ok(text.includes(`At last check\nCapacity: 30\nEnrolled: ${enrolled}\nAvailable: ${available}`));
    for (const value of ['CS 100', 'Intro to Computing', '202710', '001', '01234', statusLabel,
      'At last check', 'Capacity', 'Enrolled', 'Available', '30', String(enrolled), String(available)]) {
      assert.ok(html.includes(`>${value}<`), `Missing HTML field: ${value}`);
    }
    assert.ok(text.includes(`View watchlist: ${origin}/dashboard`));
    assert.ok(html.includes(`href="${origin}/dashboard"`) && html.includes('>View watchlist</a>'));
    assert.equal(html.match(/class="section-detail"/g).length, 3);
    const seatColor = status === 'OPEN' ? '#166534' : '#991B1B';
    assert.match(html, new RegExp(`>Available</span>\\s*<strong[^>]*color:${seatColor}[^>]*>${available}</strong>`));
  });
}

test('missing optional details and seat counts are omitted, while known zero counts are kept', async () => {
  const missing = await courseEmail('OPEN', { title: null, section_number: '', capacity: null, enrolled: 0 });
  assert.match(missing.text, /At last check\nEnrolled: 0/);
  assert.doesNotMatch(missing.text, /^(Title|Section|Capacity|Available):/m);
  assert.match(missing.html, />Enrolled<[^]*>0<\/strong>/);
  assert.doesNotMatch(missing.html, />(Title|Section|Capacity|Available|Intro to Computing)</);

  const noStats = await courseEmail('CLOSED', { term: '202711', capacity: null, enrolled: null });
  assert.match(noStats.text, /Term: 202711/);
  assert.match(noStats.html, />202711</);
  assert.doesNotMatch(noStats.text, /At last check/);
  assert.doesNotMatch(noStats.html, /At last check/);
});

test('course email escapes dynamic text and href attributes while preserving plain text', async () => {
  const value = `<script>"'&</script>`;
  const escaped = '&lt;script&gt;&quot;&#39;&amp;&lt;/script&gt;';
  const { text, html } = await courseEmail('OPEN', {
    course: value, title: value, term: value, section_number: value, crn: value,
  }, `${origin}/"&`);
  assert.equal(text.split(value).length - 1, 5);
  assert.equal(html.split(escaped).length - 1, 5);
  assert.doesNotMatch(html, /<script>/);
  assert.ok(html.includes(`href="${origin}/&quot;&amp;/dashboard"`));
});

test('verification email has an exact fragment CTA, a visible fallback and sign-in guidance', async () => {
  const key = createSecretKey(Buffer.alloc(32, 1));
  const token = Buffer.alloc(32, 2).toString('base64url');
  const tokenHash = digestVerificationToken(token);
  const dedupeKey = verificationJobKey(tokenHash);
  const payload = encryptVerificationToken(key, token, 1, dedupeKey);
  const { message } = await prepareMessage(async () => [[{ email: recipient, issued_email: recipient, token_hash: tokenHash }]],
    { user_id: 1, dedupe_key: dedupeKey, email_type: 'verification', payload: JSON.stringify(payload) }, { key, origin });
  const link = `${origin}/verify-email#token=${token}`;
  assert.equal(message.to, recipient);
  assert.equal(message.subject, 'Verify your NJIT Course Checker email');
  assert.ok(message.text.split('\n').includes(link));
  assert.equal(message.html.split(`href="${link}"`).length - 1, 2);
  assert.ok(message.html.includes('>Verify email address</a>') && message.html.includes(`>${link}</a>`));
  assert.match(message.html, /<h1[^>]*>Verify your email address<\/h1>/);
  assert.ok(message.html.includes('If the button doesn&#39;t work, copy and paste this link into your browser:'));
  for (const copy of ['Verify your email address', 'access your dashboard and receive course availability notifications.',
    'Sign in to your account to complete verification. This link expires one hour after your request.',
    "If you didn't request this email, you can safely ignore it."]) {
    assert.ok(message.text.includes(copy));
    assert.ok(message.html.includes(copy) || message.html.includes(copy.replace("'", '&#39;')));
  }
});
