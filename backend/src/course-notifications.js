const { createHash } = require('node:crypto');

async function enqueueCourseNotifications(connection, sectionId, revision, status) {
  // Keep recipients and their watches eligible until the outbox writes commit.
  // Preference changes take an exclusive lock on the watch before cancelling jobs.
  const [watchers] = await connection.execute(`SELECT w.id AS watchlist_id, w.user_id, u.email
    FROM Watchlists w INNER JOIN Users u ON u.id = w.user_id
    WHERE w.section_id = ? AND w.notifications_enabled = TRUE AND u.email_verified = TRUE
    LOCK IN SHARE MODE`, [sectionId]);

  for (const { watchlist_id, user_id, email } of watchers) {
    const dedupeKey = createHash('sha256')
      .update(`course_availability:v1\0${sectionId}:${revision}:${watchlist_id}`).digest();
    const payload = JSON.stringify({ watchlist_id, section_id: sectionId, status_revision: revision, status,
      recipient_email_sha256: createHash('sha256').update(email).digest('hex') });
    // The caller's section lock serializes inserts for this logical event.
    await connection.execute(`INSERT INTO EmailOutbox (user_id, email_type, dedupe_key, payload, available_at, expires_at)
      SELECT ?, 'course_availability', ?, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6) + INTERVAL 1 HOUR FROM DUAL
      WHERE NOT EXISTS (SELECT 1 FROM EmailOutbox WHERE dedupe_key = ?)`, [user_id, dedupeKey, payload, dedupeKey]);
  }
}

async function cancelWatchNotifications(connection, userId, watchlistId, reason) {
  await connection.execute(`UPDATE EmailOutbox
    SET status = 'cancelled', payload = NULL, finished_at = UTC_TIMESTAMP(6), last_error_code = ?
    WHERE user_id = ? AND email_type = 'course_availability' AND status = 'pending'
      AND JSON_VALUE(payload, '$.watchlist_id') = ?`, [reason, userId, watchlistId]);
}

module.exports = { enqueueCourseNotifications, cancelWatchNotifications };
