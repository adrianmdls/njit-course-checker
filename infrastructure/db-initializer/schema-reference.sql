-- MariaDB 11.8 SHOW CREATE output for database/init/01-schema.sql.
-- The initializer adds the database's default charset and collation for comparison.

CREATE TABLE `Users` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `username` varchar(50) NOT NULL,
  `email` varchar(255) NOT NULL,
  `password_hash` varchar(255) NOT NULL,
  `email_verified` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  UNIQUE KEY `username` (`username`),
  UNIQUE KEY `email` (`email`)
) ENGINE=InnoDB;

CREATE TABLE `Sections` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `subject` varchar(10) NOT NULL,
  `term` varchar(6) NOT NULL,
  `crn` varchar(10) NOT NULL,
  `section_number` varchar(20) DEFAULT NULL,
  `capacity` int(10) unsigned DEFAULT NULL,
  `enrolled` int(10) unsigned DEFAULT NULL,
  `status` enum('OPEN','CLOSED','CANCELLED') DEFAULT NULL,
  `is_active` tinyint(1) NOT NULL DEFAULT 1,
  `last_checked_at` timestamp NULL DEFAULT NULL,
  `course_id` int(10) unsigned DEFAULT NULL,
  `status_revision` bigint(20) unsigned NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_term_crn` (`term`,`crn`),
  KEY `fk_section_course` (`course_id`),
  CONSTRAINT `fk_section_course` FOREIGN KEY (`course_id`) REFERENCES `Courses` (`id`)
) ENGINE=InnoDB;

CREATE TABLE `Watchlists` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `user_id` int(10) unsigned NOT NULL,
  `section_id` int(10) unsigned NOT NULL,
  `course_number_label` varchar(20) DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT current_timestamp(),
  `notifications_enabled` tinyint(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_user_section` (`user_id`,`section_id`),
  KEY `fk_watchlist_section` (`section_id`),
  CONSTRAINT `fk_watchlist_section` FOREIGN KEY (`section_id`) REFERENCES `Sections` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_watchlist_user` FOREIGN KEY (`user_id`) REFERENCES `Users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_watchlist_notifications` CHECK (`notifications_enabled` in (0,1))
) ENGINE=InnoDB;

CREATE TABLE `sessions` (
  `session_id` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `expires` int(10) unsigned NOT NULL,
  `data` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL,
  PRIMARY KEY (`session_id`),
  KEY `idx_sessions_expires` (`expires`)
) ENGINE=InnoDB;

CREATE TABLE `EmailOutbox` (
  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  `user_id` int(10) unsigned NOT NULL,
  `email_type` enum('verification','course_availability') NOT NULL,
  `dedupe_key` binary(32) NOT NULL,
  `payload` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`payload`)),
  `status` enum('pending','accepted','failed','cancelled') NOT NULL DEFAULT 'pending',
  `attempt_count` tinyint(3) unsigned NOT NULL DEFAULT 0,
  `available_at` datetime(6) NOT NULL,
  `expires_at` datetime(6) NOT NULL,
  `finished_at` datetime(6) DEFAULT NULL,
  `last_error_code` varchar(48) CHARACTER SET ascii COLLATE ascii_general_ci DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_email_outbox_dedupe` (`dedupe_key`),
  KEY `idx_email_outbox_pending` (`status`,`available_at`,`id`),
  KEY `idx_email_outbox_user` (`user_id`),
  CONSTRAINT `fk_email_outbox_user` FOREIGN KEY (`user_id`) REFERENCES `Users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_email_outbox_attempts` CHECK (`attempt_count` <= 3),
  CONSTRAINT `chk_email_outbox_schedule` CHECK (`available_at` <= `expires_at`),
  CONSTRAINT `chk_email_outbox_state` CHECK (`status` = 'pending' and `payload` is not null and json_type(`payload`) = 'OBJECT' and `finished_at` is null or `status` in ('accepted','failed','cancelled') and `payload` is null and `finished_at` is not null)
) ENGINE=InnoDB;

CREATE TABLE `EmailVerificationTokens` (
  `user_id` int(10) unsigned NOT NULL,
  `email` varchar(255) NOT NULL,
  `token_hash` binary(32) NOT NULL,
  `issued_at` datetime(6) NOT NULL,
  `expires_at` datetime(6) NOT NULL,
  PRIMARY KEY (`user_id`),
  CONSTRAINT `fk_email_verification_user` FOREIGN KEY (`user_id`) REFERENCES `Users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_email_verification_expiry` CHECK (`expires_at` > `issued_at`)
) ENGINE=InnoDB;

CREATE TABLE `Courses` (
  `id` int(10) unsigned NOT NULL AUTO_INCREMENT,
  `subject` varchar(10) NOT NULL,
  `course_number` varchar(20) NOT NULL,
  `title` varchar(255) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_subject_course` (`subject`,`course_number`)
) ENGINE=InnoDB;

CREATE TABLE `DepartmentSyncs` (
  `subject` varchar(10) NOT NULL,
  `term` varchar(6) NOT NULL,
  `last_synced_at` timestamp NULL DEFAULT NULL,
  PRIMARY KEY (`subject`,`term`)
) ENGINE=InnoDB;
