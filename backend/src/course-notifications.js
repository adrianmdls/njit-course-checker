const { createHash } = require('node:crypto');

async function lockWatchers(connection, sectionId) {
  const [watchers] = await connection.execute(`SELECT w.id AS watchlist_id, w.user_id,
      w.notifications_enabled, u.email_verified, u.email
    FROM Watchlists w INNER JOIN Users u ON u.id = w.user_id
    WHERE w.section_id = ? ORDER BY w.user_id
    LOCK IN SHARE MODE`, [sectionId]);
  return watchers;
}

async function enqueueCourseNotification(connection, sectionId, revision, status, { watchlist_id, user_id, email }) {
  const dedupeKey = createHash('sha256')
    .update(`course_availability:v1\0${sectionId}:${revision}:${watchlist_id}`).digest();
  const payload = JSON.stringify({ watchlist_id, section_id: sectionId, status_revision: revision, status,
    recipient_email_sha256: createHash('sha256').update(email).digest('hex') });
  // The caller's section lock serializes inserts for this logical event.
  await connection.execute(`INSERT INTO EmailOutbox (user_id, email_type, dedupe_key, payload, available_at, expires_at)
    SELECT ?, 'course_availability', ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6) + INTERVAL 1 HOUR FROM DUAL
    WHERE NOT EXISTS (SELECT 1 FROM EmailOutbox WHERE dedupe_key = ?)`, [user_id, dedupeKey, payload, dedupeKey]);
}

async function reconcileCourseNotifications(connection, changes) {
  // Like watch mutations, acquire watch locks before changing any outbox rows.
  // Collect all watch locks first so a later watch cannot wait on an earlier outbox write.
  const watched = [];
  for (const change of changes.sort((left, right) => left.sectionId - right.sectionId)) {
    watched.push({ ...change, watchers: await lockWatchers(connection, change.sectionId) });
  }
  for (const { sectionId, revision, status, notify, watchers } of watched) {
    for (const watcher of watchers) {
      await connection.execute(`UPDATE EmailOutbox FORCE INDEX (idx_email_outbox_user)
        SET status = 'cancelled', payload = NULL, finished_at = UTC_TIMESTAMP(6), last_error_code = 'section_superseded'
        WHERE user_id = ? AND email_type = 'course_availability' AND status = 'pending'
          AND JSON_VALUE(payload, '$.watchlist_id') = ? AND JSON_VALUE(payload, '$.section_id') = ?
          AND CASE WHEN JSON_VALUE(payload, '$.status_revision') REGEXP '^[1-9][0-9]{0,19}$'
            THEN CAST(JSON_VALUE(payload, '$.status_revision') AS DECIMAL(20,0)) END < CAST(? AS DECIMAL(20,0))`,
      [watcher.user_id, String(watcher.watchlist_id), String(sectionId), revision]);
      if (notify && Number(watcher.notifications_enabled) === 1 && Number(watcher.email_verified) === 1) {
        await enqueueCourseNotification(connection, sectionId, revision, status, watcher);
      }
    }
  }
}

async function cancelWatchNotifications(connection, userId, watchlistId, reason) {
  await connection.execute(`UPDATE EmailOutbox
    SET status = 'cancelled', payload = NULL, finished_at = UTC_TIMESTAMP(6), last_error_code = ?
    WHERE user_id = ? AND email_type = 'course_availability' AND status = 'pending'
      AND JSON_VALUE(payload, '$.watchlist_id') = ?`, [reason, userId, watchlistId]);
}

module.exports = { reconcileCourseNotifications, cancelWatchNotifications };
