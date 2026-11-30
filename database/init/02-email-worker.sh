#!/usr/bin/env bash
# Sourced by the MariaDB entrypoint or run with bash for manual provisioning.
(
    set +x
    set -euo pipefail

    initializing=false
    if [[ ${BASH_SOURCE[0]} != "$0" ]]; then initializing=true; fi
    password=${EMAIL_WORKER_DB_PASSWORD:-}
    if [[ $initializing == true || ${1:-} == --check-config ]]; then
        if [[ ${EMAIL_ENABLED:-false} == false && -z $password ]]; then exit 0; fi
    fi
    if [[ ! $password =~ ^[0-9a-fA-F]{64}$ ]]; then
        echo 'Set EMAIL_WORKER_DB_PASSWORD to 64 hexadecimal characters.' >&2
        exit 1
    fi
    if [[ -z ${MARIADB_ROOT_PASSWORD:-} ]]; then
        echo 'Set DB_ROOT_PASSWORD in the Compose environment before provisioning the email worker.' >&2
        exit 1
    fi
    if [[ ${1:-} == --check-config && $initializing == false ]]; then exit 0; fi

    # An init hook can fail after MariaDB has written its system tables. Keep
    # Compose unhealthy on a subsequent restart until provisioning succeeds.
    incomplete=/var/lib/mysql/.email-worker-init-incomplete
    if [[ $initializing == true ]]; then touch "$incomplete"; fi

    socket=(--protocol=socket)
    if [[ $initializing == true && -n ${SOCKET:-} ]]; then socket+=(--socket="$SOCKET"); fi
    admin() { MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb "${socket[@]}" --user=root --batch "$@"; }
    worker() { MYSQL_PWD="$password" mariadb "${socket[@]}" --user=njit_email_worker --batch "$@"; }

    if ! admin -e 'SELECT 1' >/dev/null 2>&1; then
        echo 'Unable to connect as MariaDB root. Check DB_ROOT_PASSWORD for this volume.' >&2
        exit 1
    fi
    if ! admin njit_course_checker >/dev/null 2>&1 <<'SQL'
SELECT status_revision FROM Sections LIMIT 0;
SELECT notifications_enabled FROM Watchlists LIMIT 0;
SELECT id FROM EmailOutbox LIMIT 0;
SELECT user_id FROM EmailVerificationTokens LIMIT 0;
SQL
    then
        echo 'Apply migration 06 before provisioning the email worker.' >&2
        exit 1
    fi
    if ! printf "CREATE USER IF NOT EXISTS 'njit_email_worker'@'%%' IDENTIFIED BY '%s';\n" "$password" |
        admin >/dev/null 2>&1; then
        echo 'Unable to create the local email worker database account.' >&2
        exit 1
    fi
    if ! worker -e 'SELECT 1' >/dev/null 2>&1; then
        echo 'EMAIL_WORKER_DB_PASSWORD does not authenticate as the existing njit_email_worker account. Use its original password.' >&2
        exit 1
    fi
    if ! admin < /opt/njit/email-worker-grants.sql >/dev/null 2>&1 ||
        ! worker -e 'SELECT id FROM njit_course_checker.EmailOutbox LIMIT 0' >/dev/null 2>&1; then
        echo 'Unable to grant or verify email worker database permissions.' >&2
        exit 1
    fi
    if [[ -e $incomplete ]]; then rm "$incomplete"; fi
)
