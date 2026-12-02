const express = require('express');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const argon2 = require('argon2');
const { rateLimit } = require('express-rate-limit');
const crypto = require('node:crypto');
const { readVerificationKey } = require('./verification-token');
const { issueVerification, verifyEmail, queueVerification, readVerificationCooldown } = require('./email-verification');
const { normalizeMailbox } = require('./mailbox');
const withTransaction = require('./db-transaction');

class RegistrationConflict extends Error {}

const mailboxError = 'Enter a single email address like name@example.com. Use up to 254 characters, with no more than 64 before the @.';
const currentPasswordRequired = 'Enter your current password (up to 128 characters).';

function validPassword(password, minimum = 15) {
  if (typeof password !== 'string') return false;
  const length = [...password].length;
  return length >= minimum && length <= 128;
}

function fieldError(res, status, fields) {
  return res.status(status).json({ error: 'Check the highlighted fields', fields });
}

async function insertUser(db, username, email, hash) {
  try {
    const [result] = await db.execute('INSERT INTO Users (username, email, password_hash) VALUES (?, ?, ?)',
      [username, email, hash]);
    return result.insertId;
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') throw new RegistrationConflict();
    throw error;
  }
}

module.exports = async function createAuth(pool, { emailDeliveryReady = async () => true } = {}) {
  const production = process.env.APP_ENV === 'production';
  if (!['development', 'production'].includes(process.env.APP_ENV)) throw new Error('Set APP_ENV');
  const origin = new URL(process.env.APP_ORIGIN).origin;
  if (process.env.APP_ORIGIN !== origin) throw new Error('APP_ORIGIN must be an exact origin');
  if (production && !origin.startsWith('https://')) throw new Error('Production requires HTTPS APP_ORIGIN');
  if (!process.env.SESSION_SECRET || Buffer.byteLength(process.env.SESSION_SECRET) < 32) {
    throw new Error('SESSION_SECRET must contain at least 32 random bytes');
  }
  const sessionSecret = process.env.SESSION_SECRET;
  const credentialKey = crypto.createHmac('sha256', sessionSecret).update('njit:session-credentials:v1').digest();
  const verificationKey = readVerificationKey();
  // The migration must be applied explicitly; do not create schema on startup.
  await pool.query('SELECT session_id, expires, data FROM sessions LIMIT 0');
  const sessionConnection = { async query(sql, params) {
    try { return await pool.query(sql, params); }
    catch (error) {
      // The store can log query errors in debug mode. SQL may contain serialized session data.
      const message = error.message === 'Queue limit reached.' ? error.message : 'Session store query failed.';
      throw Object.assign(new Error(message), { code: error.code });
    }
  } };
  const store = new MySQLStore({ createDatabaseTable: false, endConnectionOnClose: false, clearExpired: false,
    expiration: 30 * 60 * 1000, checkExpirationInterval: 15 * 60 * 1000 }, sessionConnection);
  await store.onReady();
  // Catch cleanup errors so a database outage cannot cause an unhandled rejection.
  const cleanup = setInterval(() => {
    store.clearExpiredSessions().catch(error => console.error('Session cleanup failed:', error.code || 'UNKNOWN'));
  }, 15 * 60 * 1000);
  cleanup.unref();
  const cookieName = production ? '__Host-njit.sid' : 'njit.sid';
  const cookie = { httpOnly: true, sameSite: 'lax', secure: production, path: '/', maxAge: 30 * 60 * 1000 };
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (production && !req.secure) return res.status(400).json({ error: 'HTTPS required' });
    next();
  });
  // Same-origin JSON API: require both a custom header and an exact Origin on mutations.
  function requireMutation(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.get('Origin') !== origin || req.get('X-Requested-With') !== 'NJIT-Course-Checker') {
      return res.status(403).json({ error: 'Invalid request origin' });
    }
    if (!req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
    next();
  }
  router.use(requireMutation);
  const limiter = (limit, windowMs, options) => rateLimit({ windowMs, limit, standardHeaders: 'draft-8',
    legacyHeaders: false, message: { error: 'Too many attempts; try again later' }, ...options });
  // Run before session access and expensive password hashing.
  router.use('/login', limiter(10, 15 * 60 * 1000));
  router.use('/register', limiter(5, 60 * 60 * 1000));
  const verificationMailLimit = limiter(10, 60 * 1000);
  router.post(['/resend-verification', '/change-email'], verificationMailLimit);
  const accountWindow = 15 * 60 * 1000;
  router.post(['/change-password', '/delete-account'], limiter(20, accountWindow));
  const accountLimit = limiter(5, accountWindow, { keyGenerator: req => String(req.user.id) });
  router.use(express.json({ limit: '8kb' }));
  const sessionOptions = { name: cookieName, secret: sessionSecret, store,
    resave: false, saveUninitialized: false, rolling: true, cookie };
  const sessionMiddleware = session(sessionOptions);
  const restoreSession = session({ ...sessionOptions, rolling: false });
  router.use((req, res, next) => {
    // A delayed restoration must never replace a cookie issued by a newer login.
    // Normal authenticated API activity still renews the rolling session cookie.
    res.locals.restoringSession = ['GET', 'HEAD'].includes(req.method) && /^\/me\/?$/i.test(req.path);
    (res.locals.restoringSession ? restoreSession : sessionMiddleware)(req, res, next);
  });
  const fields = 'id, username, email, email_verified, created_at';
  const safeUser = ({ id, username, email, email_verified, created_at }) => ({
    id, username, email, created_at,
    email_verified: Boolean(email_verified),
    email_verification_required: Boolean(verificationKey && !email_verified),
  });
  async function sessionUser(user) {
    return user.email_verification_required
      ? { ...user, verification_cooldown_ms: await readVerificationCooldown(pool, user.id), ...await deliveryHint() }
      : user;
  }
  async function deliveryHint() {
    return verificationKey && !await emailDeliveryReady() ? { email_delivery_delayed: true } : {};
  }
  const hashOptions = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
  const dummyHash = await argon2.hash(crypto.randomBytes(32), hashOptions);
  const changeSession = (req, method) => new Promise((resolve, reject) => {
    req.session[method](error => error ? reject(error) : resolve());
  });
  const bindCredential = (userId, hash) => crypto.createHmac('sha256', credentialKey)
    .update(`${userId}\0${hash}`).digest('hex');
  function clearSessionCookie(res) {
    res.clearCookie(cookieName, { httpOnly: true, sameSite: 'lax', secure: production, path: '/' });
  }
  async function startSession(req, userId, hash, authenticatedAt) {
    await changeSession(req, 'regenerate');
    req.session.userId = userId;
    req.session.authenticatedAt = authenticatedAt;
    req.session.credentialBinding = bindCredential(userId, hash);
    await changeSession(req, 'save');
  }
  async function discardRevokedSession(req) {
    try { await changeSession(req, 'destroy'); }
    catch (error) { console.error('Session cleanup failed:', error.code || 'UNKNOWN'); }
  }
  async function requireSession(req, res, next) {
    if (!req.session.userId) return res.status(401).json({ error: 'Authentication required' });
    if (Date.now() - req.session.authenticatedAt >= 8 * 60 * 60 * 1000) {
      await changeSession(req, 'destroy');
      // Even an expired restoration can finish after a successful new login.
      if (!res.locals.restoringSession) clearSessionCookie(res);
      return res.status(401).json({ error: 'Session expired' });
    }
    const [[user]] = await pool.execute(`SELECT ${fields}, password_hash FROM Users WHERE id = ?`, [req.session.userId]);
    const binding = req.session.credentialBinding;
    if (!user || typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding) ||
        !crypto.timingSafeEqual(Buffer.from(binding, 'hex'), Buffer.from(bindCredential(user.id, user.password_hash), 'hex'))) {
      // A late response for a revoked session must leave a newer cookie intact.
      await discardRevokedSession(req);
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.user = safeUser(user);
    req.passwordHash = user.password_hash;
    next();
  }
  function requireAccount(req, res, next) {
    if (req.get('X-Expected-User-Id') !== String(req.user.id)) {
      return res.status(409).json({ error: 'The signed-in account has changed', code: 'ACCOUNT_CHANGED' });
    }
    next();
  }
  // Application routers use this gate. Verification routes use requireSession.
  function requireAuth(req, res, next) {
    return requireSession(req, res, () => {
      if (req.user.email_verification_required) {
        return res.status(403).json({ error: 'Email verification required', code: 'EMAIL_VERIFICATION_REQUIRED' });
      }
      next();
    });
  }
  router.post('/register', async (req, res) => {
    const { username, email, password } = req.body || {};
    const address = normalizeMailbox(email);
    const errors = {};
    if (typeof username !== 'string' || !/^[A-Za-z0-9_]{3,50}$/.test(username)) {
      errors.username = 'Use 3–50 letters, digits, or underscores.';
    }
    if (!address) errors.email = mailboxError;
    if (!validPassword(password)) {
      errors.password = 'Use 15–128 characters.';
    }
    if (Object.keys(errors).length) return fieldError(res, 400, errors);
    const hash = await argon2.hash(password, hashOptions);
    try {
      if (verificationKey) {
        await withTransaction(pool, async connection => {
          const userId = await insertUser(connection, username, address, hash);
          await issueVerification(connection, verificationKey, userId, address);
        });
      } else {
        await insertUser(pool, username, address, hash);
      }
    } catch (error) {
      if (error instanceof RegistrationConflict) return res.status(409).json({ error: 'Unable to register with these details' });
      throw error;
    }
    res.status(201).json({
      message: 'Account created. Please log in.',
      verification_email_queued: Boolean(verificationKey),
      ...await deliveryHint(),
    });
  });
  function requireVerificationEnabled(req, res, next) {
    if (!verificationKey) return res.status(503).json({ error: 'Email verification is unavailable' });
    next();
  }
  router.post('/verify-email', requireSession, requireVerificationEnabled, requireAccount, async (req, res) => {
    if (!await verifyEmail(pool, req.user.id, req.body?.token)) {
      return res.status(400).json({ error: 'Invalid or expired verification token' });
    }
    res.sendStatus(204);
  });
  async function sendVerification(req, res, replacementEmail) {
    const result = await queueVerification(pool, verificationKey, req.user.id, replacementEmail);
    if (result.status === 'unavailable') {
      return res.status(409).json({ error: 'Unable to request email verification' });
    }
    if (result.status === 'cooldown') {
      return res.set('Retry-After', String(result.retryAfter)).status(429).json({ error: 'Too many attempts; try again later' });
    }
    if (result.status === 'invalid') {
      return res.status(400).json({ error: 'Correct your email address before requesting a new link.', code: 'INVALID_STORED_EMAIL' });
    }
    if (result.status === 'unchanged') {
      return fieldError(res, 400, { email: 'Enter a different email address, or use the resend button for your current address.' });
    }
    if (result.status === 'duplicate') {
      return fieldError(res, 409, { email: 'This email address is already in use.' });
    }
    res.status(202).json({ verification_cooldown_ms: result.cooldownMs });
  }
  router.post('/resend-verification', requireSession, requireVerificationEnabled, requireAccount, (req, res) => {
    return sendVerification(req, res);
  });
  router.post('/change-email', requireSession, requireVerificationEnabled, requireAccount, (req, res) => {
    if (req.user.email_verified) return res.status(409).json({ error: 'Unable to request email verification' });
    const address = normalizeMailbox(req.body?.email);
    if (!address) return fieldError(res, 400, { email: mailboxError });
    return sendVerification(req, res, address);
  });
  router.post('/login', async (req, res) => {
    const { identifier, password } = req.body || {};
    if (typeof identifier !== 'string' || !identifier.trim() || identifier.length > 255 || !validPassword(password, 1)) {
      return res.status(400).json({ error: 'Provide a username/email and password' });
    }
    const column = identifier.includes('@') ? 'email' : 'username';
    const [users] = await pool.execute(`SELECT ${fields}, password_hash FROM Users WHERE ${column} = ?`, [identifier.trim()]);
    const user = users[0];
    const valid = await argon2.verify(user?.password_hash || dummyHash, password);
    if (!user || !valid) return res.status(401).json({ error: 'Invalid username/email or password' });
    const authenticatedUser = await sessionUser(safeUser(user));
    await startSession(req, user.id, user.password_hash, Date.now());
    res.json({ user: authenticatedUser });
  });
  router.post('/logout', requireSession, requireAccount, async (req, res) => {
    await changeSession(req, 'destroy');
    clearSessionCookie(res);
    res.sendStatus(204);
  });

  async function verifyCurrentPassword(req, res, password) {
    if (await argon2.verify(req.passwordHash, password)) return true;
    fieldError(res, 400, { currentPassword: 'Current password is incorrect.' });
    return false;
  }
  async function writeWithCurrentCredential(req, res, work) {
    const applied = await withTransaction(pool, async connection => {
      const [[user]] = await connection.execute('SELECT password_hash FROM Users WHERE id = ? FOR UPDATE', [req.user.id]);
      if (user?.password_hash !== req.passwordHash) return false;
      await work(connection);
      return true;
    });
    if (!applied) {
      await discardRevokedSession(req);
      res.status(401).json({ error: 'Authentication required' });
    }
    return applied;
  }
  router.post('/change-password', requireAuth, requireAccount, accountLimit, async (req, res) => {
    const { currentPassword, newPassword, confirmNewPassword } = req.body || {};
    const errors = {};
    if (!validPassword(currentPassword, 1)) errors.currentPassword = currentPasswordRequired;
    if (!validPassword(newPassword)) errors.newPassword = 'Use 15–128 characters.';
    if (typeof confirmNewPassword !== 'string' || !confirmNewPassword || confirmNewPassword !== newPassword) {
      errors.confirmNewPassword = 'Passwords do not match.';
    }
    if (Object.keys(errors).length) return fieldError(res, 400, errors);
    if (!await verifyCurrentPassword(req, res, currentPassword)) return;
    if (Buffer.from(currentPassword).equals(Buffer.from(newPassword))) {
      return fieldError(res, 400, { newPassword: 'Choose a password different from your current password.' });
    }

    const hash = await argon2.hash(newPassword, hashOptions);
    const { authenticatedAt } = req.session;
    if (!await writeWithCurrentCredential(req, res, connection =>
      connection.execute('UPDATE Users SET password_hash = ? WHERE id = ?', [hash, req.user.id]))) return;
    try {
      await startSession(req, req.user.id, hash, authenticatedAt);
    } catch {
      await discardRevokedSession(req);
      clearSessionCookie(res);
      return res.json({ session: 'reauthenticate' });
    }
    res.json({ session: 'rotated' });
  });
  router.post('/delete-account', requireAuth, requireAccount, accountLimit, async (req, res) => {
    const { currentPassword } = req.body || {};
    if (!validPassword(currentPassword, 1)) return fieldError(res, 400, { currentPassword: currentPasswordRequired });
    if (!await verifyCurrentPassword(req, res, currentPassword)) return;
    if (!await writeWithCurrentCredential(req, res, connection =>
      connection.execute('DELETE FROM Users WHERE id = ?', [req.user.id]))) return;
    await discardRevokedSession(req);
    clearSessionCookie(res);
    res.sendStatus(204);
  });
  router.get('/me', requireSession, async (req, res) => res.json({ user: await sessionUser(req.user) }));
  return { router, sessionMiddleware, requireAuth, requireMutation, requireAccount, async close() {
    clearInterval(cleanup);
    await store.close();
  } };
};
