-- Apply once to the existing application schema after backing it up.
-- MariaDB DDL commits implicitly. Inspect the schema before resuming a partial upgrade.
ALTER TABLE Sections
    ADD COLUMN status_revision BIGINT UNSIGNED NOT NULL DEFAULT 0;

ALTER TABLE Watchlists
    ADD COLUMN notifications_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD CONSTRAINT chk_watchlist_notifications CHECK (notifications_enabled IN (0, 1));

CREATE TABLE EmailVerificationTokens (
    user_id INT UNSIGNED PRIMARY KEY,
    email VARCHAR(255) NOT NULL,
    token_hash BINARY(32) NOT NULL,
    issued_at DATETIME(6) NOT NULL,
    expires_at DATETIME(6) NOT NULL,

    CONSTRAINT fk_email_verification_user FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE,
    CONSTRAINT chk_email_verification_expiry CHECK (expires_at > issued_at)
) ENGINE=InnoDB;

CREATE TABLE EmailOutbox (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    email_type ENUM('verification', 'course_availability') NOT NULL,
    dedupe_key BINARY(32) NOT NULL,
    payload JSON NULL DEFAULT NULL,
    status ENUM('pending', 'accepted', 'failed', 'cancelled') NOT NULL DEFAULT 'pending',
    attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
    available_at DATETIME(6) NOT NULL,
    expires_at DATETIME(6) NOT NULL,
    finished_at DATETIME(6) NULL DEFAULT NULL,
    last_error_code VARCHAR(48) CHARACTER SET ascii NULL DEFAULT NULL,

    UNIQUE KEY uq_email_outbox_dedupe (dedupe_key),
    KEY idx_email_outbox_pending (status, available_at, id),
    KEY idx_email_outbox_user (user_id),
    CONSTRAINT fk_email_outbox_user FOREIGN KEY (user_id) REFERENCES Users(id) ON DELETE CASCADE,
    CONSTRAINT chk_email_outbox_attempts CHECK (attempt_count <= 3),
    CONSTRAINT chk_email_outbox_schedule CHECK (available_at <= expires_at),
    CONSTRAINT chk_email_outbox_state CHECK (
        (status = 'pending' AND payload IS NOT NULL AND JSON_TYPE(payload) = 'OBJECT' AND finished_at IS NULL)
        OR (status IN ('accepted', 'failed', 'cancelled') AND payload IS NULL AND finished_at IS NOT NULL)
    )
) ENGINE=InnoDB;
