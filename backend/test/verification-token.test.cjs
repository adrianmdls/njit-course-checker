const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { test } = require('node:test');
const createAuth = require('../src/auth');
const {
  readVerificationKey, generateVerificationToken, digestVerificationToken, verificationJobKey,
  encryptVerificationToken, decryptVerificationToken,
} = require('../src/verification-token');

test('verification tokens use canonical base64url and hash the 32 random bytes', () => {
  const token = generateVerificationToken();
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(token));
  const bytes = Buffer.from(token, 'base64url');
  assert.equal(bytes.length, 32);
  assert.deepEqual(digestVerificationToken(token), createHash('sha256').update(bytes).digest());

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const nonCanonical = token.slice(0, -1) + alphabet[alphabet.indexOf(token.at(-1)) + 1];
  for (const value of [undefined, {}, token.slice(1), token + '=', '!' + token.slice(1), nonCanonical]) {
    assert.equal(digestVerificationToken(value), null);
  }
});

test('AES-GCM round trips tokens with a fresh nonce and rejects tampering and context changes', () => {
  const key = readVerificationKey({ EMAIL_ENABLED: 'true', EMAIL_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('hex') });
  const token = generateVerificationToken();
  const digest = digestVerificationToken(token);
  const dedupeKey = verificationJobKey(digest);
  const first = encryptVerificationToken(key, token, 17, dedupeKey);
  const second = encryptVerificationToken(key, token, 17, dedupeKey);
  assert.ok(first.nonce !== second.nonce, 'each encryption must use its own nonce');
  for (const payload of [first, second]) {
    assert.ok(decryptVerificationToken(key, payload, 17, dedupeKey) === token, 'decryption must recover the original token');
  }

  const rejects = /Invalid encrypted verification token/;
  for (const field of ['nonce', 'ciphertext', 'tag']) {
    const data = Buffer.from(first[field], 'base64url');
    data[0] ^= 1;
    const tampered = { ...first, [field]: data.toString('base64url') };
    assert.throws(() => decryptVerificationToken(key, tampered, 17, dedupeKey), rejects);
  }
  assert.throws(() => decryptVerificationToken(key, first, 18, dedupeKey), rejects);
  assert.throws(() => decryptVerificationToken(key, first, 17, randomBytes(32)), rejects);
  assert.throws(() => decryptVerificationToken(key, { ...first, tag: '' }, 17, dedupeKey), rejects);
});

test('enabled verification requires a valid dedicated key before auth accesses the database', async t => {
  const original = process.env;
  process.env = { ...original, APP_ENV: 'development', APP_ORIGIN: 'http://localhost:8080',
    SESSION_SECRET: 'verification-test-session-secret', EMAIL_ENABLED: 'true' };
  t.after(() => { process.env = original; });

  assert.equal(readVerificationKey({}), null);
  assert.equal(readVerificationKey({ EMAIL_ENABLED: 'false', EMAIL_TOKEN_ENCRYPTION_KEY: 'unused' }), null);
  assert.throws(() => readVerificationKey({ EMAIL_ENABLED: 'yes' }), /EMAIL_ENABLED must be true or false/);
  const pool = { query() { assert.fail('invalid configuration must fail before database access'); } };
  for (const invalid of [undefined, '', 'c'.repeat(63), 'x'.repeat(64), 'c'.repeat(63) + '\n', 'c'.repeat(64) + '\n']) {
    if (invalid === undefined) delete process.env.EMAIL_TOKEN_ENCRYPTION_KEY;
    else process.env.EMAIL_TOKEN_ENCRYPTION_KEY = invalid;
    await assert.rejects(createAuth(pool), {
      message: 'EMAIL_TOKEN_ENCRYPTION_KEY must be 32 bytes encoded as 64 hex characters.',
    });
  }
});
