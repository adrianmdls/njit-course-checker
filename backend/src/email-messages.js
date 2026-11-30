const { createHash, timingSafeEqual } = require('node:crypto');
const { decryptVerificationToken, digestVerificationToken, verificationJobKey } = require('./verification-token');

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = value => String(value).replace(/[&<>"']/g, character => entities[character]);
const validId = value => Number.isInteger(value) && value > 0 && value <= 4294967295;

function readOrigin(env) {
  let url;
  try { url = new URL(env.APP_ORIGIN); } catch { throw new Error('Set APP_ORIGIN to an exact HTTP(S) origin.'); }
  if (url.origin !== env.APP_ORIGIN || !['http:', 'https:'].includes(url.protocol) ||
      (env.APP_ENV === 'production' && url.protocol !== 'https:')) {
    throw new Error('Set APP_ORIGIN to an exact HTTP(S) origin. Production requires HTTPS.');
  }
  return url.origin;
}

async function verificationMessage(execute, job, payload, key, origin) {
  const [[user]] = await execute(`SELECT u.email, t.email AS issued_email, t.token_hash
    FROM Users u INNER JOIN EmailVerificationTokens t ON t.user_id = u.id
    WHERE u.id = ? AND u.email_verified = FALSE AND t.expires_at > UTC_TIMESTAMP(6)`, [job.user_id]);
  if (!user || user.email !== user.issued_email || !timingSafeEqual(job.dedupe_key, verificationJobKey(user.token_hash))) {
    return { cancellation: 'VERIFICATION_INELIGIBLE' };
  }
  let token;
  try { token = decryptVerificationToken(key, payload, job.user_id, job.dedupe_key); }
  catch { return { failure: 'INVALID_PAYLOAD' }; }
  if (!timingSafeEqual(digestVerificationToken(token), user.token_hash)) return { failure: 'INVALID_PAYLOAD' };

  const link = `${origin}/verify-email#token=${token}`;
  return { message: { to: user.email, subject: 'Verify your NJIT Course Checker email',
    text: `Verify your email address using this link:\n${link}\n\nSign in with the account that requested it. The link expires one hour after it was requested.`,
    html: `<p><a href="${escapeHtml(link)}">Verify your email address</a></p><p>Sign in with the account that requested it. The link expires one hour after it was requested.</p>`,
  } };
}

async function courseMessage(execute, job, payload, origin) {
  const { watchlist_id, section_id, status_revision, status, recipient_email_sha256 } = payload;
  if (!validId(watchlist_id) || !validId(section_id) || typeof status_revision !== 'string' ||
      !/^[1-9]\d{0,19}$/.test(status_revision) || BigInt(status_revision) > 18446744073709551615n ||
      !['OPEN', 'CLOSED'].includes(status) || typeof recipient_email_sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(recipient_email_sha256)) return { failure: 'INVALID_PAYLOAD' };

  const [[section]] = await execute(`SELECT u.email, s.term, s.crn, s.section_number, s.capacity, s.enrolled, c.title,
    COALESCE(CONCAT(c.subject, ' ', c.course_number), NULLIF(w.course_number_label, ''), s.subject) AS course
    FROM Watchlists w INNER JOIN Users u ON u.id = w.user_id
    INNER JOIN Sections s ON s.id = w.section_id LEFT JOIN Courses c ON c.id = s.course_id
    WHERE w.id = ? AND w.user_id = ? AND w.section_id = ? AND w.notifications_enabled = TRUE
      AND u.email_verified = TRUE AND s.is_active = TRUE AND s.status = ? AND s.status_revision = CAST(? AS UNSIGNED)`,
  [watchlist_id, job.user_id, section_id, status, status_revision]);
  if (!section || createHash('sha256').update(section.email).digest('hex') !== recipient_email_sha256) {
    return { cancellation: 'COURSE_NOTIFICATION_INELIGIBLE' };
  }

  const opened = status === 'OPEN';
  const details = [ ['Course', section.course], ['Title', section.title], ['Term', section.term], ['CRN', section.crn],
    ['Section', section.section_number], ['Status', opened ? 'Open' : 'Closed'], ['Capacity', section.capacity],
    ['Enrollment', section.enrolled] ];
  if (section.capacity !== null && section.enrolled !== null) {
    details.push(['Available seats', Math.max(0, section.capacity - section.enrolled)]);
  }
  const fields = details.filter(([, value]) => value !== null && value !== '');
  const link = `${origin}/dashboard`;
  const heading = `A section on your watchlist ${opened ? 'opened' : 'closed'}.`;
  const notice = 'Course availability may change. Check Banner for current availability.';
  return { message: { to: section.email, subject: opened ? 'NJIT course section opened' : 'NJIT course section closed',
    text: `${heading}\n\n${fields.map(([label, value]) => `${label}: ${value}`).join('\n')}\n\n${notice}\nWatchlist: ${link}`,
    html: `<p>${heading}</p><ul>${fields.map(([label, value]) => `<li><strong>${label}:</strong> ${escapeHtml(value)}</li>`).join('')}</ul><p>${notice}</p><p><a href="${escapeHtml(link)}">View your watchlist</a></p>`,
  } };
}

function prepareMessage(execute, job, { key, origin }) {
  let payload;
  try { payload = JSON.parse(job.payload); } catch { return { failure: 'INVALID_PAYLOAD' }; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { failure: 'INVALID_PAYLOAD' };
  if (job.email_type === 'verification') return verificationMessage(execute, job, payload, key, origin);
  if (job.email_type === 'course_availability') return courseMessage(execute, job, payload, origin);
  return { failure: 'INVALID_PAYLOAD' };
}

module.exports = { readOrigin, prepareMessage };
