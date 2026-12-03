const {
  createCipheriv, createDecipheriv, createHash, createSecretKey, randomBytes,
} = require('node:crypto');

const tokenBytes = 32;
const nonceBytes = 12;
const tagBytes = 16;

function decodeBase64url(value, bytes) {
  if (typeof value !== 'string' || value.length !== Math.ceil(bytes * 4 / 3)) return null;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === bytes && decoded.toString('base64url') === value ? decoded : null;
}

function readEmailEnabled(env = process.env) {
  const enabled = env.EMAIL_ENABLED ?? 'false';
  if (enabled !== 'true' && enabled !== 'false') throw new Error('EMAIL_ENABLED must be true or false.');
  return enabled === 'true';
}

function readVerificationKey(env = process.env) {
  if (!readEmailEnabled(env)) return null;

  const key = env.EMAIL_TOKEN_ENCRYPTION_KEY;
  if (typeof key !== 'string' || key.length !== 64 || /[^0-9a-f]/i.test(key)) {
    throw new Error('EMAIL_TOKEN_ENCRYPTION_KEY must be 32 bytes encoded as 64 hex characters.');
  }
  return createSecretKey(Buffer.from(key, 'hex'));
}

function generateVerificationToken() {
  return randomBytes(tokenBytes).toString('base64url');
}

function digestVerificationToken(token) {
  const decoded = decodeBase64url(token, tokenBytes);
  return decoded && createHash('sha256').update(decoded).digest();
}

function verificationJobKey(digest) {
  return createHash('sha256').update('email-verification-job:v1\0').update(digest).digest();
}

function authenticatedData(userId, dedupeKey) {
  const user = Buffer.alloc(4);
  user.writeUInt32BE(userId);
  return Buffer.concat([Buffer.from('email-verification:v1\0'), user, dedupeKey]);
}

function encryptVerificationToken(key, token, userId, dedupeKey) {
  const decoded = decodeBase64url(token, tokenBytes);
  if (!decoded) throw new Error('Invalid verification token.');

  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagBytes });
  cipher.setAAD(authenticatedData(userId, dedupeKey));
  const ciphertext = Buffer.concat([cipher.update(decoded), cipher.final()]);
  return {
    nonce: nonce.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
  };
}

function decryptVerificationToken(key, payload, userId, dedupeKey) {
  const nonce = decodeBase64url(payload?.nonce, nonceBytes);
  const ciphertext = decodeBase64url(payload?.ciphertext, tokenBytes);
  const tag = decodeBase64url(payload?.tag, tagBytes);
  if (!nonce || !ciphertext || !tag) throw new Error('Invalid encrypted verification token.');

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: tagBytes });
    decipher.setAAD(authenticatedData(userId, dedupeKey));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('base64url');
  } catch {
    throw new Error('Invalid encrypted verification token.');
  }
}

module.exports = {
  readEmailEnabled, readVerificationKey, generateVerificationToken, digestVerificationToken, verificationJobKey,
  encryptVerificationToken, decryptVerificationToken,
};
