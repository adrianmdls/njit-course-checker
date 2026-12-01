const { timingSafeEqual } = require('node:crypto');
const {
  generateVerificationToken, digestVerificationToken, verificationJobKey, encryptVerificationToken,
} = require('./verification-token');
const withTransaction = require('./db-transaction');
const { isMailbox } = require('./mailbox');

async function issueVerification(connection, key, userId, email) {
  const token = generateVerificationToken();
  const digest = digestVerificationToken(token);
  const dedupeKey = verificationJobKey(digest);
  const payload = encryptVerificationToken(key, token, userId, dedupeKey);

  await connection.execute(`INSERT INTO EmailVerificationTokens (user_id, email, token_hash, issued_at, expires_at)
    VALUES (?, ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6) + INTERVAL 1 HOUR)
    ON DUPLICATE KEY UPDATE email = VALUES(email), token_hash = VALUES(token_hash),
      issued_at = VALUES(issued_at), expires_at = VALUES(expires_at)`, [userId, email, digest]);
  await connection.execute(`INSERT INTO EmailOutbox (user_id, email_type, dedupe_key, payload, available_at, expires_at)
    SELECT user_id, 'verification', ?, ?, issued_at, expires_at FROM EmailVerificationTokens WHERE user_id = ?`,
    [dedupeKey, JSON.stringify(payload), userId]);
}

async function lockUser(connection, userId) {
  const [[user]] = await connection.execute('SELECT email, email_verified FROM Users WHERE id = ? FOR UPDATE', [userId]);
  return user;
}

async function cancelPending(connection, userId, dedupeKey) {
  const jobFilter = dedupeKey ? ' AND dedupe_key = ?' : '';
  const params = dedupeKey ? [userId, dedupeKey] : [userId];
  await connection.execute(`UPDATE EmailOutbox SET status = 'cancelled', payload = NULL, finished_at = UTC_TIMESTAMP(6)
    WHERE user_id = ? AND email_type = 'verification' AND status = 'pending'${jobFilter}`, params);
}

async function verifyEmail(pool, userId, submittedToken) {
  const digest = digestVerificationToken(submittedToken);
  if (!digest) return false;

  return withTransaction(pool, async connection => {
    const user = await lockUser(connection, userId);
    if (!user || user.email_verified) return false;

    const [[token]] = await connection.execute(`SELECT email, token_hash FROM EmailVerificationTokens
      WHERE user_id = ? AND expires_at > UTC_TIMESTAMP(6) FOR UPDATE`, [userId]);
    if (!token || token.email !== user.email || !timingSafeEqual(token.token_hash, digest)) return false;

    await connection.execute('UPDATE Users SET email_verified = TRUE WHERE id = ?', [userId]);
    await connection.execute('DELETE FROM EmailVerificationTokens WHERE user_id = ?', [userId]);
    await cancelPending(connection, userId, verificationJobKey(digest));
    return true;
  });
}

async function readVerificationCooldown(db, userId, lock = false) {
  const [[token]] = await db.execute(`SELECT TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(6),
    issued_at + INTERVAL 1 MINUTE) AS cooldown_us
    FROM EmailVerificationTokens WHERE user_id = ?${lock ? ' FOR UPDATE' : ''}`, [userId]);
  return Math.max(0, Math.ceil(Number(token?.cooldown_us ?? 0) / 1000));
}

async function queueVerification(pool, key, userId, replacementEmail) {
  return withTransaction(pool, async connection => {
    const user = await lockUser(connection, userId);
    if (!user || user.email_verified) return { status: 'unavailable' };
    if (replacementEmail === user.email) return { status: 'unchanged' };
    const email = replacementEmail ?? user.email;
    if (!isMailbox(email)) return { status: 'invalid' };

    const cooldownMs = await readVerificationCooldown(connection, userId, true);
    if (cooldownMs > 0) return { status: 'cooldown', retryAfter: Math.ceil(cooldownMs / 1000) };

    if (replacementEmail !== undefined) {
      try {
        await connection.execute('UPDATE Users SET email = ? WHERE id = ?', [email, userId]);
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') return { status: 'duplicate' };
        throw error;
      }
    }
    await cancelPending(connection, userId);
    await issueVerification(connection, key, userId, email);
    return { status: 'queued', cooldownMs: await readVerificationCooldown(connection, userId) };
  });
}

module.exports = { issueVerification, verifyEmail, queueVerification, readVerificationCooldown };
