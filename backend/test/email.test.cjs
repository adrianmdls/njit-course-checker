const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { inspect } = require('node:util');
const nodemailer = require('nodemailer');
const createMailer = require('../src/email');
const { normalizeMailbox } = require('../src/mailbox');

const config = {
  EMAIL_ENABLED: 'true', EMAIL_FROM: 'course-checker@example.invalid',
  SMTP_HOST: 'smtp.example.invalid', SMTP_PORT: '587', SMTP_TLS_MODE: 'starttls',
};
const message = { to: 'student+alerts@example.invalid', subject: 'Course update', text: 'Private message body' };

function mockTransport(t, handlers = {}) {
  const transport = {
    sendMail: t.mock.fn(handlers.sendMail ?? (async ({ to }) => ({ accepted: [to] }))),
    verify: t.mock.fn(handlers.verify ?? (async () => true)),
  };
  const create = t.mock.method(nodemailer, 'createTransport', () => transport);
  return { ...transport, create };
}

test('email defaults to disabled and performs no transport operations', async t => {
  const transport = mockTransport(t);
  for (const env of [{}, { EMAIL_ENABLED: 'false', SMTP_PORT: 'invalid', SMTP_USER: 'unused' }]) {
    const mailer = createMailer(env);
    assert.deepEqual(await mailer.send(), { status: 'disabled' });
    assert.deepEqual(await mailer.verify(), { status: 'disabled' });
  }
  assert.equal(transport.create.mock.callCount(), 0);
});

test('configuration errors name the invalid setting before creating a transport', t => {
  const transport = mockTransport(t);
  assert.throws(() => createMailer({ EMAIL_ENABLED: 'yes' }), /EMAIL_ENABLED/);
  for (const setting of ['EMAIL_FROM', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_TLS_MODE']) {
    assert.throws(() => createMailer({ ...config, [setting]: undefined }), new RegExp(setting));
  }
  for (const invalid of ['Display Name <sender@example.invalid>', 'sender@example.invalid,other@example.invalid', 'sender@example.invalid\r\n']) {
    assert.throws(() => createMailer({ ...config, EMAIL_FROM: invalid }), /EMAIL_FROM/);
  }
  for (const invalid of ['https://smtp.example.invalid', 'smtp.example.invalid:587', '-smtp.example.invalid']) {
    assert.throws(() => createMailer({ ...config, SMTP_HOST: invalid }), /SMTP_HOST/);
  }
  for (const invalid of ['', '0', '-1', '65536', '587.5', '587junk', '1e2', '0x19', ' 587']) {
    assert.throws(() => createMailer({ ...config, SMTP_PORT: invalid }), /SMTP_PORT/);
  }
  for (const invalid of ['', 'tls', 'STARTTLS']) {
    assert.throws(() => createMailer({ ...config, SMTP_TLS_MODE: invalid }), /SMTP_TLS_MODE/);
  }
  assert.equal(transport.create.mock.callCount(), 0);
});

test('both SMTP credentials are required when either is configured', () => {
  for (const auth of [{ SMTP_USER: 'test-user' }, { SMTP_PASSWORD: 'test-password' },
    { SMTP_USER: 'test-user', SMTP_PASSWORD: ' ' }]) {
    assert.throws(() => createMailer({ ...config, ...auth }), /SMTP_USER and SMTP_PASSWORD/);
  }
});

test('plaintext SMTP is restricted to unauthenticated development', t => {
  const transport = mockTransport(t);
  const plaintext = { ...config, SMTP_HOST: 'mailpit', SMTP_PORT: '1025', SMTP_TLS_MODE: 'none' };
  assert.throws(() => createMailer(plaintext), /APP_ENV=development/);
  assert.throws(() => createMailer({ ...plaintext, APP_ENV: 'production' }), /APP_ENV=development/);
  assert.throws(() => createMailer({ ...plaintext, APP_ENV: 'development', SMTP_USER: 'test-user', SMTP_PASSWORD: 'test-password' }), /no SMTP credentials/);
  assert.equal(transport.create.mock.callCount(), 0);

  createMailer({ ...plaintext, APP_ENV: 'development', SMTP_USER: '', SMTP_PASSWORD: '' });
  const [options] = transport.create.mock.calls[0].arguments;
  assert.equal(options.host, 'mailpit');
  assert.equal(options.port, 1025);
  assert.equal(options.auth, undefined);
  assert.equal(options.secure, false);
  assert.equal(options.requireTLS, false);
  assert.equal(options.ignoreTLS, true);
});

test('STARTTLS and implicit TLS use strict hostname verification and bounded timeouts', t => {
  const transport = mockTransport(t);
  for (const [mode, port, secure, requireTLS] of [['starttls', 587, false, true], ['implicit', 465, true, false]]) {
    const env = { ...config, SMTP_TLS_MODE: mode, SMTP_PORT: String(port), SMTP_USER: 'test-user', SMTP_PASSWORD: 'exact password ' };
    assert.throws(() => createMailer({ ...env, SMTP_HOST: '127.0.0.1' }), /DNS hostname/);
    createMailer(env);
    const [options] = transport.create.mock.calls.at(-1).arguments;
    assert.deepEqual(options, {
      host: config.SMTP_HOST, port, auth: { user: 'test-user', pass: 'exact password ' },
      secure, requireTLS, ignoreTLS: false, opportunisticTLS: false,
      tls: { servername: config.SMTP_HOST, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      pool: false, disableFileAccess: true, disableUrlAccess: true,
      logger: false, debug: false, transactionLog: false,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 30000,
    });
  }
});

test('send fixes the sender, allows one recipient and returns only the acceptance status', async t => {
  const transport = mockTransport(t, {
    sendMail: async ({ to }) => ({ accepted: [to], envelope: { to: [to] }, response: '250 internal details' }),
  });
  const mailer = createMailer(config);
  const html = '<p>Course update</p>';
  const overrides = { from: 'override@example.invalid', cc: 'other@example.invalid', bcc: 'other@example.invalid',
    envelope: { from: 'override@example.invalid', to: ['other@example.invalid'] },
    headers: { Bcc: 'other@example.invalid' }, attachments: [{ path: '/local/file' }] };
  assert.deepEqual(await mailer.send({ ...message, html, ...overrides }), { status: 'accepted' });
  assert.deepEqual(await mailer.send(message), { status: 'accepted' });
  assert.deepEqual(transport.sendMail.mock.calls[0].arguments, [{ from: config.EMAIL_FROM, ...message, html }]);
  assert.equal(transport.create.mock.callCount(), 1);
  assert.equal(transport.verify.mock.callCount(), 0);
  assert.deepEqual(await mailer.verify(), { status: 'verified' });
  assert.equal(transport.verify.mock.callCount(), 1);
});

test('invalid recipients and message content are rejected before SMTP', async t => {
  const transport = mockTransport(t);
  const mailer = createMailer(config);
  for (const to of [undefined, '', [message.to], { address: message.to }, `Student <${message.to}>`,
    `${message.to},other@example.invalid`, `${message.to};other@example.invalid`,
    `Group: ${message.to};`, `${message.to}\r\nBcc: other@example.invalid`, 'student..alias@example.invalid']) {
    await assert.rejects(mailer.send({ ...message, to }), { code: 'EMAIL_INVALID_RECIPIENT', retryable: false });
  }
  for (const invalid of [{ subject: 'Update\nBcc: other@example.invalid' }, { text: { path: '/local/file' } },
    { html: { path: 'https://example.invalid/body' } }]) {
    await assert.rejects(mailer.send({ ...message, ...invalid }), { code: 'EMAIL_INVALID_MESSAGE', retryable: false });
  }
  assert.equal(transport.sendMail.mock.callCount(), 0);
});

test('account normalization and SMTP use the same mailbox boundaries', async t => {
  const transport = mockTransport(t);
  const mailer = createMailer(config);
  const domain = `${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
  for (const to of ['student.name+alias@example.invalid', `${'a'.repeat(64)}@${domain}`]) {
    const address = normalizeMailbox(`  ${to.toUpperCase()}  `);
    assert.equal(address, to);
    assert.deepEqual(await mailer.send({ ...message, to: address }), { status: 'accepted' });
  }
  for (const to of ['student@localhost', 'student@-example.invalid', 'student@example..invalid',
    'student@example.invalid\r\n', 'stüdent@example.invalid', 'Kate@example.invalid',
    `${'a'.repeat(65)}@example.invalid`, `a@${'b'.repeat(64)}.example`, `${'a'.repeat(64)}@${domain}d`]) {
    assert.equal(normalizeMailbox(to), null, to);
    await assert.rejects(mailer.send({ ...message, to }), { code: 'EMAIL_INVALID_RECIPIENT' });
  }
  assert.equal(transport.sendMail.mock.callCount(), 2);
});

test('send and verify classify failures without exposing transport details', async t => {
  const privateDetails = `raw response with ${message.to}, ${message.text}, SMTP credentials and a verification token`;
  const underlying = new Error(privateDetails, { cause: new Error(privateDetails) });
  underlying.response = privateDetails;
  const fail = async () => { throw underlying; };
  mockTransport(t, { sendMail: fail, verify: fail });
  const mailer = createMailer(config);
  for (const [code, responseCode, originalCode, expectedCode, retryable] of [
    ['EENVELOPE', 450, undefined, 'EMAIL_TEMPORARY_FAILURE', true],
    ['EENVELOPE', 550, undefined, 'EMAIL_REJECTED', false],
    ['EAUTH', 454, undefined, 'EMAIL_TEMPORARY_FAILURE', true],
    ['EAUTH', 535, undefined, 'EMAIL_AUTH_FAILED', false],
    ['ETLS', 502, undefined, 'EMAIL_TLS_FAILED', false],
    ['ETLS', undefined, undefined, 'EMAIL_TLS_FAILED', true],
    ['ESOCKET', undefined, 'ERR_TLS_CERT_ALTNAME_INVALID', 'EMAIL_TLS_FAILED', false],
    ['ETIMEDOUT', undefined, undefined, 'EMAIL_UNAVAILABLE', true],
  ]) {
    Object.assign(underlying, { code, responseCode, originalCode });
    for (const operation of [() => mailer.send(message), () => mailer.verify()]) {
      await assert.rejects(operation, error => {
        assert.equal(error.code, expectedCode);
        assert.equal(error.retryable, retryable);
        assert.doesNotMatch(inspect(error), /raw response|credentials|verification token|student\+alerts|Private message body/);
        assert.equal(error.cause, undefined);
        assert.equal(error.response, undefined);
        return true;
      });
    }
  }
});

test('send reports a retryable failure when SMTP acceptance is unconfirmed', async t => {
  mockTransport(t, { sendMail: async () => ({ accepted: [], rejected: [message.to] }) });
  await assert.rejects(createMailer(config).send(message), { code: 'EMAIL_ACCEPTANCE_UNCONFIRMED', retryable: true });
});

test('a standalone Node process can construct the real transport without I/O or app dependencies', () => {
  const result = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const dns = require('node:dns');
    const net = require('node:net');
    const { mock } = require('node:test');
    const attempt = () => assert.fail('unexpected network I/O during initialization');
    mock.method(net.Socket.prototype, 'connect', attempt);
    mock.method(net.Server.prototype, 'listen', attempt);
    mock.method(dns, 'lookup', attempt);
    mock.method(dns, 'resolve4', attempt);
    mock.method(dns, 'resolve6', attempt);
    const createMailer = require(${JSON.stringify(require.resolve('../src/email'))});
    assert.equal(typeof createMailer().send, 'function');
    const applicationModules = /[\\\\/]node_modules[\\\\/](?:express|mysql2|express-session|express-mysql-session)[\\\\/]|[\\\\/]src[\\\\/](?:server|db|auth)\\.js$/;
    assert.ok(Object.keys(require.cache).every(path => !applicationModules.test(path)));
  `], { env: config, encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
