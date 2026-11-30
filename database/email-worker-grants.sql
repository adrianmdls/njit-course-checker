GRANT SELECT (id, user_id, email_type, dedupe_key, payload, status, attempt_count, available_at, expires_at, finished_at),
    UPDATE (status, payload, finished_at, last_error_code, attempt_count, available_at), DELETE
    ON njit_course_checker.EmailOutbox TO 'njit_email_worker'@'%';
GRANT SELECT (user_id, email, token_hash, expires_at), DELETE
    ON njit_course_checker.EmailVerificationTokens TO 'njit_email_worker'@'%';
GRANT SELECT (id, email, email_verified) ON njit_course_checker.Users TO 'njit_email_worker'@'%';
GRANT SELECT (id, user_id, section_id, notifications_enabled, course_number_label)
    ON njit_course_checker.Watchlists TO 'njit_email_worker'@'%';
GRANT SELECT (id, term, crn, section_number, capacity, enrolled, course_id, subject, is_active, status, status_revision)
    ON njit_course_checker.Sections TO 'njit_email_worker'@'%';
GRANT SELECT (id, subject, course_number, title) ON njit_course_checker.Courses TO 'njit_email_worker'@'%';
