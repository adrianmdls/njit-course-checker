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

const red = '#D60000';
const slate = '#0F172A';
const secondary = '#475569';
const border = '#E2E8F0';
const surface = '#F8FAFC';
const green = '#166534';
const mutedRed = '#991B1B';
const wrap = 'overflow-wrap:anywhere;word-wrap:break-word;';
const paragraph = 'margin:0 0 12px;font-size:15px;line-height:1.5;';
const brand = 'NJIT Course Checker';

function emailHtml({ heading, intro, icon, accent, tint, content, footer }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <title>${escapeHtml(heading)}</title>
  <style>
    @media screen and (max-width:480px) {
      .email-gutter {padding:12px 8px !important;}
      .email-header {padding:16px 18px !important;}
      .email-content {padding:20px 18px !important;}
      .email-heading {font-size:25px !important;}
      .section-detail {display:block !important;padding:3px 0 !important;}
      .section-detail-value {display:inline !important;margin-left:8px;}
      .seat-stat {display:block !important;text-align:left !important;border-left:0 !important;padding:7px 12px !important;}
      .seat-stat + .seat-stat {border-top:1px solid ${border};}
      .seat-value {display:inline !important;float:right;}
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#F1F5F9;color:${slate};font-family:system-ui,-apple-system,'Segoe UI',Arial,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#F1F5F9" style="background-color:#F1F5F9;">
    <tr><td align="center" class="email-gutter" style="padding:24px 12px;">
      <!--[if mso]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#FFFFFF" style="width:100%;max-width:600px;background-color:#FFFFFF;border:1px solid ${border};border-radius:14px;border-spacing:0;box-shadow:0 4px 14px rgba(15,23,42,.07);">
        <tr><td class="email-header" bgcolor="${red}" style="padding:16px 28px;background-color:${red};color:#FFFFFF;border-radius:13px 13px 0 0;font-size:19px;font-weight:700;line-height:24px;">${brand}</td></tr>
        <tr><td class="email-content" style="padding:24px 28px;color:${secondary};font-size:15px;line-height:1.5;">
          ${icon ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 10px;">
            <tr><td width="44" height="44" align="center" bgcolor="${tint}" style="background-color:${tint};color:${accent};border-radius:50%;font:700 24px/44px Arial,sans-serif;"><span aria-hidden="true">${icon}</span></td></tr>
          </table>` : ''}
          <h1 class="email-heading" style="margin:0 0 6px;color:${slate};font-size:29px;line-height:1.2;">${escapeHtml(heading)}</h1>
          <p style="margin:0 0 16px;">${escapeHtml(intro)}</p>
          ${content}
          <p style="margin:14px 0 0;padding-top:12px;border-top:1px solid ${border};font-size:13px;line-height:1.5;">${escapeHtml(footer)}</p>
        </td></tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body>
</html>`;
}

function primaryAction(label, link) {
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 12px;">
    <tr><td align="center" bgcolor="${red}" style="background-color:${red};border-radius:8px;mso-padding-alt:13px 12px;">
      <a href="${escapeHtml(link)}" style="display:block;padding:13px 12px;mso-padding-alt:0;color:#FFFFFF;font-size:16px;font-weight:700;line-height:22px;text-decoration:none;">${escapeHtml(label)}</a>
    </td></tr>
  </table>`;
}

const present = ([, value]) => value != null && value !== '';
const textFields = fields => fields.map(([label, value]) => `${label}: ${value}`).join('\n');

function courseCard(section, details, status, accent, tint) {
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="${surface}" style="width:100%;table-layout:fixed;margin:0 0 14px;background-color:${surface};border:1px solid ${border};border-radius:10px;">
    <tr>
      <td valign="top" style="padding:12px 0 5px 14px;${wrap}">
        <p style="margin:0;color:${slate};font-size:20px;font-weight:700;line-height:1.3;">${escapeHtml(section.course)}</p>
      </td>
      <td width="72" valign="top" align="right" style="padding:12px 14px 5px 0;">
        <span style="display:inline-block;padding:3px 9px;background-color:${tint};color:${accent};border-radius:12px;font-size:13px;font-weight:700;">${escapeHtml(status)}</span>
      </td>
    </tr>
    ${section.title ? `<tr><td colspan="2" style="padding:0 14px 6px;${wrap}">${escapeHtml(section.title)}</td></tr>` : ''}
    ${details.length ? `<tr><td colspan="2" style="padding:0 14px 10px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="table-layout:fixed;">
        <tr>${details.map(([label, value]) => `<td class="section-detail" valign="top" style="padding:3px 8px 0 0;font-size:13px;${wrap}">
          <span>${escapeHtml(label)}</span>
          <strong class="section-detail-value" style="display:block;color:${slate};font-size:14px;font-weight:600;">${escapeHtml(value)}</strong>
        </td>`).join('')}</tr>
      </table>
    </td></tr>` : ''}
  </table>`;
}

function seatStats(stats) {
  if (!stats.length) return '';
  return `<h2 style="margin:0 0 6px;color:${secondary};font-size:14px;line-height:20px;">At last check</h2>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="${surface}" style="width:100%;table-layout:fixed;margin:0 0 14px;background-color:${surface};border:1px solid ${border};border-radius:10px;">
    <tr>${stats.map(([label, value, color = slate], index) => `<td class="seat-stat" align="center" style="padding:8px 4px;${index ? `border-left:1px solid ${border};` : ''}">
      <span style="font-size:13px;">${escapeHtml(label)}</span>
      <strong class="seat-value" style="display:block;color:${color};font-size:17px;line-height:22px;">${escapeHtml(value)}</strong>
    </td>`).join('')}</tr>
  </table>`;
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
  const heading = 'Verify your email address';
  const intro = 'Verify your email to access your dashboard and receive course availability notifications.';
  const signIn = 'Sign in to your account to complete verification. This link expires one hour after your request.';
  const fallback = "If the button doesn't work, copy and paste this link into your browser:";
  const footer = "If you didn't request this email, you can safely ignore it.";
  const safeLink = escapeHtml(link);
  return { message: { to: user.email, subject: 'Verify your NJIT Course Checker email',
    text: `${brand}\n\n${heading}\n${intro}\n\nVerify email address:\n${link}\n\n${signIn}\n\n${footer}`,
    html: emailHtml({ heading, intro, footer,
      content: `${primaryAction('Verify email address', link)}
        <p style="${paragraph}">${signIn}</p>
        <p style="margin:0;font-size:13px;line-height:1.5;">
          ${escapeHtml(fallback)}
          <a href="${safeLink}" style="display:block;margin-top:3px;color:${secondary};font-size:12px;text-decoration:underline;${wrap}word-break:break-all;">${safeLink}</a>
        </p>`,
    }),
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
      AND u.email_verified = TRUE AND s.is_active = TRUE AND s.status = ? AND s.status_revision = CAST(? AS UNSIGNED)
      AND EXISTS (SELECT 1 FROM EmailOutbox j WHERE j.id = CAST(? AS UNSIGNED) AND j.user_id = w.user_id
        AND j.email_type = 'course_availability' AND j.status = 'pending' AND j.expires_at > UTC_TIMESTAMP(6))`,
  [watchlist_id, job.user_id, section_id, status, status_revision, job.id]);
  if (!section || createHash('sha256').update(section.email).digest('hex') !== recipient_email_sha256) {
    return { cancellation: 'COURSE_NOTIFICATION_INELIGIBLE' };
  }

  const opened = status === 'OPEN';
  const statusLabel = opened ? 'Open' : 'Closed';
  const accent = opened ? green : mutedRed;
  const tint = opened ? '#DCFCE7' : '#FEE2E2';
  const details = [['Term', section.term], ['Section', section.section_number], ['CRN', section.crn]].filter(present);
  const available = section.capacity == null || section.enrolled == null ? null : Math.max(0, section.capacity - section.enrolled);
  const availableColor = opened || available === 0 ? accent : slate;
  const stats = [
    ['Capacity', section.capacity], ['Enrolled', section.enrolled], ['Available', available, availableColor],
  ].filter(present);
  const fields = [['Course', section.course], ['Title', section.title], ['Status', statusLabel], ...details].filter(present);
  const link = `${origin}/dashboard`;
  const heading = opened ? 'A section just opened!' : 'A section just closed.';
  const intro = opened ? 'Good news! A section on your watchlist is now open.' : 'A section on your watchlist is no longer open.';
  const notice = 'Course availability may change. Check Banner for current availability.';
  const footer = opened ? 'Manage these alerts using the Notify switch on your watchlist.' :
    'This section may reopen. You’ll continue to receive alerts while Notify is enabled on your watchlist.';
  const statsText = stats.length ? `\n\nAt last check\n${textFields(stats)}` : '';
  return { message: { to: section.email, subject: opened ? 'NJIT course section opened' : 'NJIT course section closed',
    text: `${brand}\n\n${heading}\n${intro}\n\n${textFields(fields)}${statsText}\n\nView watchlist: ${link}\n${notice}\n\n${footer}`,
    html: emailHtml({ heading, intro, icon: opened ? '&#10003;' : undefined, accent, tint, footer,
      content: `${courseCard(section, details, statusLabel, accent, tint)}${seatStats(stats)}
        ${primaryAction('View watchlist', link)}
        <p style="margin:0;font-size:13px;line-height:1.5;">${notice}</p>`,
    }),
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
