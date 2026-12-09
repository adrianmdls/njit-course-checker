# Express Backend

Express handles accounts, course search, watchlists, and updates from the
checker. It saves data in MariaDB. In Compose, Nginx forwards `/api/` to
`backend:3000`. See [Operations](../docs/operations.md) to start the app.

## API Endpoints

| Method | Path | Request or result |
|---|---|---|
| GET | `/api/health` | Runs `SELECT 1`. Returns `200` when connected or `503` on failure. |
| GET | `/api/ready` | Runtime readiness. Returns `200` when core database reads and the writable-mode check pass and the enabled worker is ready, or `503` with a coarse database and email status. |
| POST | `/api/auth/register` | JSON with `username`, `email`, and `password`. Returns `201` with `message` and the boolean `verification_email_queued`. |
| POST | `/api/auth/login` | JSON with `identifier` (username or email) and `password`. Returns the user and a session cookie on success or `401` for invalid credentials. |
| GET | `/api/auth/me` | Returns the session user or `401` for a missing or expired session. |
| POST | `/api/auth/logout` | Send `{}`. Destroys the session, clears the cookie, and returns `204`. |
| POST | `/api/auth/verify-email` | Send `{"token":"..."}` with a session. Returns `204` on success or `400` for an invalid, expired, superseded, or used token. |
| POST | `/api/auth/resend-verification` | Send `{}` with a session. Returns `202` when queued, `400` if the stored address needs correction, `409` for an already verified account, or `429` with `Retry-After` when throttled. |
| POST | `/api/auth/change-email` | Send `{"email":"new@example.com"}` with an unverified session. Returns `202` when saved and queued, `400` for invalid or unchanged email, `409` for a duplicate or already verified account, or `429` with `Retry-After` when throttled. |
| GET | `/api/courses/options` | Returns searchable terms and the departments with active, linked sections. |
| GET | `/api/courses` | Returns matching sections and pagination. Requires `term` and `subject`. |
| GET | `/api/watchlist` | Returns `{"sections":[...]}` for the signed-in user. Each row includes boolean `notifications_enabled`. |
| POST | `/api/watchlist` | Send `{"section_id":123}`. Returns `201`, `409` for a duplicate, or `404` if the section is missing. |
| PATCH | `/api/watchlist/:sectionId` | Send only `{"notifications_enabled":true}` or `{"notifications_enabled":false}`. Returns `200` with `section_id` and the saved boolean, `400` for invalid input, or `404` if the user has no such watch. |
| DELETE | `/api/watchlist/:sectionId` | Send `{}`. Returns `204` on removal or `404` if the user has no such watch. |
| GET | `/api/internal/sync/targets` | Returns distinct watched department/term pairs. |
| POST | `/api/internal/sync/department` | Accepts a department snapshot and returns counts for courses, sections, and status changes. |

## Authentication and Watchlists

Registration accepts usernames of 3–50 letters, digits, or underscores and
passwords of 15–128 Unicode code points. Registration, email correction, and
SMTP use a single bare ASCII mailbox with a dot-atom local part and a dotted
DNS domain. The mailbox limit is 254 characters, with up to 64 before the
`@`. Registration and correction trim surrounding whitespace, lowercase
the address, and reject line breaks. Validation errors identify the affected
inputs in a `fields` object such as `{"fields":{"email":"..."}}`.
Passwords are hashed with Argon2id. Registration returns a generic `409`
for duplicate usernames or emails. Log in after registration. The per-IP
limits are 10 login attempts per 15 minutes and five registration requests
per hour. Further requests in the window return `429`.

MariaDB stores sessions across backend restarts. Login regenerates the session
ID. The cookie is HttpOnly and SameSite=Lax, with a 30-minute idle timeout and a
session age limit of eight hours. In production it is also Secure and named
`__Host-njit.sid`. Ordinary authenticated requests renew the idle cookie.
`GET` and `HEAD /api/auth/me` leave the cookie alone so a delayed response
can't overwrite a newer login cookie.

Sessions are bound to the current password hash with a server-side HMAC keyed
from `SESSION_SECRET`. Keep that secret stable across backend restarts. The
first rollout requires users with older cookies to sign in again. When
rolling back to code that predates credential binding, pause the backend and
clear the `sessions` table before serving requests with the older backend.
This prevents previously revoked cookies from authenticating again.

Course search and watchlists require a session. Auth and watchlist mutations
require JSON, an exact `Origin` matching `APP_ORIGIN`, and the header
`X-Requested-With: NJIT-Course-Checker`. Auth JSON is limited to 8 KiB and
watchlist JSON to 1 KiB. Production requires HTTPS through the trusted proxy.
Auth, search, watchlist, and internal sync responses use `Cache-Control: no-store`.

Account Settings uses the same sign-in and email verification rules as the
Account page. Send `X-Expected-User-Id` with the
displayed user's numeric ID on both routes.

| Endpoint | Body | Success |
|---|---|---|
| `POST /api/auth/change-password` | `currentPassword`, `newPassword`, `confirmNewPassword` | `200` with `{"session":"rotated"}` and a new cookie, or `{"session":"reauthenticate"}` if the change commits and the browser must sign in again |
| `POST /api/auth/delete-account` | `currentPassword` | `204` and a cleared cookie |

Both routes check the current password. Together they allow 20 requests per
IP and five per signed-in account every 15 minutes. Further requests
return `429` with `Retry-After`. Incorrect passwords and invalid fields return
`400`. Password change rejects reuse, revokes all previous sessions, and keeps
the original absolute deadline on the fresh session. Account deletion removes
the user's watches, notification preferences, verification tokens, and email
outbox rows in one database transaction. Other sessions are rejected immediately
and removed on access or expiry. SMTP may still accept a message that passed
the worker's final sendability check before deletion took effect.

Watchlist writes use the authenticated user's ID and a positive section ID up
to 4294967295. POST takes a JSON integer. PATCH and DELETE take a decimal path ID.
Watchlist routes reject query parameters. The database enforces one watch per
user and section. Existing watches on inactive or unlinked sections stay visible.
Notifications default to off for new watches. With email disabled, any signed-in
user can save a preference. With email enabled, watchlist routes require a
verified address. The checker uses all saved watches for priority checks
regardless of the email preference.

## Course Search

`GET /api/courses/options` takes no query parameters. It returns
`{"terms":[{"code":"202710","departments":["CS","IT"]}]}`, with departments
sorted alphabetically. Only active sections linked to a course supply
departments. See [configuration](#configuration) for how terms are selected.

| Parameter | Values |
|---|---|
| `term` | Required six-digit Banner term ending in `10`, `50`, `90`, or `95` |
| `subject` | Required uppercase department code of up to 10 alphanumeric characters, starting with a letter |
| `query` | Optional number prefix such as `280` or a matching full code such as `CS 280`. Case and spacing are normalized. |
| `status` | `OPEN`, `CLOSED`, or `CANCELLED` |
| `sort` | `course` (default), `crn`, or `availability` (capacity minus enrollment) |
| `order` | `asc` (default) or `desc` |
| `limit` | Integer from 1 to 100, default 50 |
| `offset` | Integer from 0 to 2147483647, default 0 |

A number prefix starts with a digit and has up to 20 alphanumeric characters.
The API rejects unknown, repeated, or invalid parameters with `400`. SQL uses
bound values and an allowlist of sort columns. Availability sorting puts
unknown counts last. The response contains a `sections` array and a `pagination`
object with `limit`, `offset`, and `total`. Each section has a stable ID, a string
CRN, stored status, counts, and a UTC `last_checked_at` time when available.
Unsynchronized pairs return an empty list. All results come from MariaDB.

## Internal Department Synchronization

Send `Authorization: Bearer <CHECKER_API_TOKEN>` to either internal endpoint.
Express compares token digests with a timing-safe check before parsing JSON or
querying MariaDB. Keep the token private, separate from session credentials,
and out of browser code and logs. On the default listener, both routes require
HTTPS in production.

Set `PRIVATE_CHECKER_PORT` to move both routes to a checker-only HTTP listener
with proxy trust disabled. The backend leaves the ingestion routes off its
main port. Restrict the private port to the checker at the network layer.
Every request still requires the shared bearer token. The token and ingestion
data travel unencrypted over HTTP. The [IT 342 deployment](../docs/it-342.md#start-the-checker)
uses port 3002 on its isolated demo network. End-to-end TLS protects this
traffic in production.

`GET /api/internal/sync/targets` returns distinct watched department/term pairs,
sorted by subject and term. Watches on inactive and unlinked sections count.
With no watches, the response is `{"targets":[]}`. The current checker calls
the route without a query. The API still accepts `?watched_only=true` with
the same result. Other values, repeated parameters, and unknown keys return
`400`.

The ingestion route takes JSON up to 5 MiB and up to 10,000 sections. Nginx has
the same ingestion limit and keeps its 1 MiB limit for other routes.

```json
{
  "subject": "CS",
  "term": "202710",
  "sections": [
    {
      "course": "CS 100",
      "title": "CS 100 - Roadmap to Computing",
      "crn": "12345",
      "section": "001",
      "status": "OPEN",
      "max_enrollment": 30,
      "current_enrollment": 20
    }
  ]
}
```

Express validates the whole snapshot before writing. Subject and term follow the
same rules as search. Each row needs a matching course subject, a five-digit
string CRN, a valid status, and unsigned 32-bit enrollment counts. Titles and
section labels must be nonempty and have limits of 255 and 20 characters,
respectively. Over-enrollment is allowed. Duplicate CRNs count once when their
normalized fields agree. Conflicting duplicates return
`400` with `crn` / `conflicting_crn`. Valid titles can differ across distinct
CRNs. The course gets the normalized title from its lowest CRN. The `validation`
object in a rejected snapshot response includes `field`, `reason`, and
`row_index` (zero-based, or null for an envelope error).

Express locks each department/term during a write and saves the course and
section upserts and the department completion timestamp in one transaction.
Failed writes roll back. Overlapping writes or a CRN owned by another subject
in the same term return `409`. Keep one checker producer because the lock
serializes writes without tracking snapshot order.

Sections are keyed by term and CRN so IDs and watches survive updates. Explicit
observations update and reactivate sections. Omitted rows keep their previous
values and timestamps. An empty snapshot only records department completion.
The response counts status changes on previously active sections. New or
reactivated sections establish a baseline. The response fields are `courses`,
`sections`, and `status_changes`. See [section activity](../docs/development/application-behavior.md#section-activity).

New sections start at status revision `0`. The revision advances once for an
explicit status change or reactivation, including transitions involving
`CANCELLED`. An unchanged active observation or omission keeps its revision.

## Configuration

The defaults below apply in Compose unless marked otherwise.

| Variable | Purpose |
|---|---|
| `DB_HOST`, `DB_PORT` | MariaDB address (`db:3306`). A standalone backend requires the host and defaults the port to `3306`. |
| `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Required database name, login, and password. |
| `DB_TLS_CA_FILE` | Optional PEM CA file. Use a database DNS name that matches the certificate. Leave unset for local Compose. |
| `PORT` | Express port, default `3000`. |
| `PRIVATE_CHECKER_PORT` | Optional checker-only HTTP port, distinct from `PORT`. Unset by default, including in Compose. |
| `APP_ENV` | Compose defaults to `development` for local HTTP. Use `production` for HTTPS. Set it explicitly when running Express on its own. |
| `APP_ORIGIN` | Required exact browser origin without a trailing slash. Compose defaults to `http://localhost:8080`. Production requires an HTTPS origin. |
| `SESSION_SECRET` | Required stable secret of at least 32 random bytes for signing cookies and deriving the session credential HMAC key. Changing it invalidates existing cookies. |
| `CHECKER_API_TOKEN` | Machine credential shared with the checker. An empty or unset token makes both internal routes return `503`. |
| `SEARCH_TERMS` | Search dropdown terms. Compose uses `CHECKER_TERMS`. |

Setting `DB_TLS_CA_FILE` requires certificate- and hostname-verified TLS.
Unreadable or invalid CA files fail at startup. Connection failures never
retry over plaintext.

For a standalone backend, leaving `SEARCH_TERMS` unset uses terms from active,
linked catalog rows, newest first. Set it to `[]` to expose no terms, or give one
or two distinct six-digit term strings with valid Banner suffixes. The options
endpoint preserves the configured order and includes terms with an empty
department list. An empty string or any other invalid value prevents startup.
Term configuration controls the dropdown. Stored historical records, existing
watches, and direct searches for historical terms remain available. See the
[term code table](../docs/operations.md#banner-term-codes).

## Email Verification

With `EMAIL_ENABLED=false`, registration creates an unverified account and
returns `verification_email_queued: false`. Signed-in users have normal app
access. Verification POST routes return `503` to signed-in users in this mode.

When email is enabled, an unverified user can sign in, check `/api/auth/me`,
request or confirm a link, correct their address, and sign out. The
verification screen also links to password-confirmed account deletion.
Course, watchlist, and password-change requests require verification and
return `403` with code `EMAIL_VERIFICATION_REQUIRED` before verification.
Login and `/api/auth/me` include the boolean
`email_verification_required`. Public health and checker authentication work
independently of email verification.

Set `EMAIL_ENABLED=true` on Express and the worker. Give both the same
`EMAIL_TOKEN_ENCRYPTION_KEY` from `openssl rand -hex 32` and keep it stable
while links are pending. Express fails to start with an invalid key. Point
`EMAIL_WORKER_HEALTH_URL` to the private worker endpoint when the processes
run apart. It defaults to `http://127.0.0.1:3001/health`. For Compose
settings and examples, see [Email Setup](../docs/operations.md#email-setup).

Registration saves the account, the SHA-256 digest of a one-hour token, and a
pending outbox job in one transaction. The user signs in separately. The
confirmation, resend, and correction routes require `X-Expected-User-Id`
in addition to the usual auth mutation headers. Confirmation marks the user
verified, consumes the token, and cancels and clears any pending job for that
link in the same transaction.

Resend and correction share a one-minute cooldown per account and a limit of
10 requests per IP per minute. A `202` means the new link was queued. The
response includes `verification_cooldown_ms`, which login and `/api/auth/me`
also return for unverified users when verification is enabled. A `429`
includes `Retry-After`. Resend and correction replace the old token and
clear superseded pending jobs. Correction also saves the new unique address.
A message already in flight can still arrive with an invalidated link. A user
with an unsupported legacy address must correct it before resending.

The link uses `<APP_ORIGIN>/verify-email#token=<base64url-token>` so the token
stays in the browser until confirmation. The frontend removes it from the URL
and keeps it briefly in tab storage through login and confirmation. The
worker checks that an outbound job still matches the current token, email,
and expiry before sending. Wrong-account, expired, replaced, and used links
return the same `400`.

## Course Notifications

With email enabled, sync queues one `course_availability` job per opted-in
watch with a verified email when a previously active section changes between
`OPEN` and `CLOSED`. New sections, omissions, reactivations, unchanged
observations, and changes involving `CANCELLED` create no job. A job is due
immediately and expires in one hour. Section updates and queue inserts commit
together, with one job per section revision and watch.

Turning off Notify or removing a watch cancels its pending course jobs and
clears their payloads in the same transaction. Turning Notify back on affects
future changes. Before sending, the worker checks the watch, preference,
verified address fingerprint, and current section status, activity, and
revision. A newer observation can make an older job ineligible. An SMTP send
already in progress can finish after the user opts out or deletes the account.

## Email Worker

Run the worker from `backend/` when running it outside Compose.

```bash
node src/email-worker.js
```

Use the same `APP_ORIGIN`, `EMAIL_ENABLED`, and token encryption key as
Express, with the worker's own database credentials and TLS settings. The
worker alone needs `EMAIL_FROM`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_TLS_MODE`,
and any `SMTP_USER` and `SMTP_PASSWORD`. Both processes accept `true` or
`false` for `EMAIL_ENABLED`, which defaults to `false`. Set
`SMTP_SEND_INTERVAL_MS` on the worker to wait between delivery attempts after
the previous send returns. It defaults to zero. The SES sandbox deployment
uses 1000 milliseconds.

One worker holds a database advisory lock for the schema. A second worker
exits without sending. Losing the connection or lock stops the worker.
SIGTERM and SIGINT stop polling and allow up to 60 seconds for active work
and shutdown.

The worker checks SMTP connectivity, TLS, and authentication without sending
mail, normally every 15 seconds while the loop is making progress. The private
`GET /live` endpoint reports worker progress and database lock ownership.
It returns `200` for `live` or `503` for `unavailable` or `stopping`.
The worker refreshes progress by checking the lock during an SMTP send,
including while the provider reaches its connection, greeting or socket
timeout. Compose uses `/live`.

Private `GET /health` reports delivery readiness. It returns
`200` for `ready` or `disabled` and `503` for `unavailable`, `stopping`,
or `smtp_unavailable`. Both endpoints default to `127.0.0.1:3001`. Change the
listener with `EMAIL_WORKER_HEALTH_HOST` and `EMAIL_WORKER_HEALTH_PORT`
for separate processes with a private network path.

When idle, the worker checks for due jobs every five seconds. Temporary
failures retry after five minutes, up to three attempts and before the job's
deadline. Permanent errors or exhausted attempts fail the job. Expired and
ineligible jobs are canceled. Ingestion cancels older pending notifications
when an observed section advances to a new revision. Cancellation and any
replacement job commit with the section update. The worker rechecks the course,
watch, recipient, and pending job after reserving the attempt. It holds no row
locks during SMTP.
An opt-out, watch deletion, or section change committed after that final read
can arrive too late to prevent SMTP acceptance. Acceptance means the server
took the message, which can still bounce. A crash after acceptance but before the
database update can cause duplicate delivery. Terminal jobs have their
payloads cleared. The worker cleans up expired tokens and jobs and removes
terminal records after 14 days. Cleanup also runs if the worker stays up
while delivery is disabled. Logs use job IDs and fixed codes without
recipients or message content.

## Database Startup and Readiness

Before listening, Express checks the required columns, read and write access,
writable mode, InnoDB tables, unique keys, and the named migration 06 checks
and user foreign keys with `ON DELETE CASCADE`. Write probes use `EXPLAIN`.
Migration 06 schema is needed even when email is disabled. Enabling email
adds permission checks for verification and outbox inserts. The worker
checks its own grants before processing jobs.

`/api/health` runs `SELECT 1` for database connectivity. Compose and ECS use
it for backend container health. `/api/ready` checks zero-row reads on
`Users`, `sessions`, `Courses`, and `Sections`, global and session writable
mode, and worker health when email is enabled. It returns `200` when ready,
or `503` with database and email status. Database results are cached for
10 seconds and worker results for five seconds. Use startup diagnostics for
schema or grant problems outside those runtime checks.

A worker outage can make readiness fail while users can still sign in, use
valid verification links, and queue requests. The UI shows a delivery delay.

## Database and Migrations

[01-schema.sql](../database/init/01-schema.sql) defines accounts, sessions,
the course catalog and sections, department sync times, watches, verification
tokens, and the outbox. Compose initializes the schema and app login on a
fresh volume. On a fresh host MariaDB install, create `njit_course_checker`
first, then load the schema as an operator.

```bash
mariadb --defaults-extra-file=/secure/client.cnf < database/init/01-schema.sql
```

Use a separate application user and restrict remote access to the backend
host. The app needs schema-specific reads and writes on the tables in
[db-readiness.js](src/db-readiness.js). Use the app's least-privilege
[grant list](../infrastructure/db-initializer/init-db.cjs) as a reference for
a host deployment and verify the resulting grants at startup. Keep admin
credentials out of the app. The worker should use `njit_email_worker` with
[the worker grants](../database/email-worker-grants.sql) and its own password.
That account can work on the outbox and tokens without reading password
hashes or sessions.

For RDS, use the [AWS initializer](../docs/it-342.md#initialize-rds).
It checks the schema and manages the TLS-only application account. The
Compose app account is set up by the MariaDB image for the local database.
Use the narrower grants above when you set up a host database account.

### Back Up an Existing Database

For a local Compose database, connect over its socket with the project and
files used to start `db`. From the host, the database port is `127.0.0.1:3307`.

```bash
docker compose exec db mariadb --protocol=socket --user=root -p njit_course_checker
```

Use a private location for backups. Pause writers before schema changes and
confirm you can restore the dump. From a host that can reach MariaDB, use an
operator client file with restricted permissions and connection settings for
the intended database.

```bash
umask 077
mariadb-dump --defaults-extra-file=/secure/client.cnf --single-transaction \
  --routines --events --triggers njit_course_checker > njit-backup.sql
```

### Migration Order

Inspect `SHOW CREATE TABLE` and `SHOW GRANTS`. Apply only missing migrations,
in order, from the project root. Fresh installs have the current schema.
MariaDB commits DDL one statement at a time. If an upgrade stops partway
through, inspect what applied before resuming. Compare schema, row counts,
section IDs, and watches after the upgrade.

- [001-sessions.sql](../database/migrations/001-sessions.sql) creates the session table.
- [02-course-catalog.sql](../database/migrations/02-course-catalog.sql) adds the catalog and links sections. Inspect the schema first if `Sections.course_id` exists.
- [03-cancelled-status.sql](../database/migrations/03-cancelled-status.sql) adds the `CANCELLED` status.
- [04-section-activity.sql](../database/migrations/04-section-activity.sql) adds `Sections.is_active`.
- [05-remove-snapshot-generation.sql](../database/migrations/05-remove-snapshot-generation.sql) optionally drops two experimental columns.
- [Migration 06](#migration-06) adds the verification and notification schema.

### Migrations 04 and 05

For 04, check `SHOW COLUMNS FROM Sections LIKE 'is_active'`. If the column
exists, check that it is a compatible boolean or TINYINT, `NOT NULL` with
default 1 and only 0/1 data. Investigate any difference. If absent, apply 04
once before deploying the backend. Check relevant triggers and defaults and
keep old and new ingestion writers from running together.

```bash
mariadb --defaults-extra-file=/secure/client.cnf njit_course_checker \
  < database/migrations/04-section-activity.sql
```

Verify the column and default, section counts, and watches. Existing rows
start active. Keep the new column if you roll back the app.

Before running 05, verify 04 and the current ingestion code are in use.
Inspect `Sections` and `DepartmentSyncs`, plus indexes, triggers, views,
routines, events, and external consumers for dependencies on
`snapshot_generation`. Back up any generation values you need. Record
counts, IDs, watches, activity flags, and timestamps before dropping columns.

```bash
mariadb --defaults-extra-file=/secure/client.cnf njit_course_checker \
  < database/migrations/05-remove-snapshot-generation.sql
```

Check that both generation columns are absent and the saved rows, watches,
activity flags, and timestamps are unchanged. The two ALTER statements
commit separately and may lock or rebuild tables. After fixing a partial
failure, `DROP COLUMN IF EXISTS` lets you retry. The migration has no down
step. Recovering the dropped values requires the backup and a reviewed schema
change. Leave unrelated experimental columns alone and check custom defaults
or triggers before using the current app or rolling back to older code.

### Migration 06

[06-email-outbox.sql](../database/migrations/06-email-outbox.sql) adds the
verification and outbox tables, default-off watch preferences, and section
revisions starting at zero. The current backend requires this schema in both
email modes. Keep the additive schema if you roll back the application.

[Back up the database](#back-up-an-existing-database) and check the
[migration order](#migration-order) before applying 06. Pause application and
checker writes. For an existing Compose volume, stop the checker, backend,
and worker if running, using the original Compose project, files, and
profiles. Keep the original root password for the volume. From the project
root, start just MariaDB so it picks up the current environment.

```bash
docker compose up -d db
```

Wait for MariaDB to accept socket connections. Run this command only if
migration 06 is missing.

```bash
docker compose exec -T db bash -c \
  'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb --protocol=socket --user=root njit_course_checker' \
  < database/migrations/06-email-outbox.sql
```

On a standalone MariaDB host, apply the same SQL file using your operator
client settings. For RDS, use the
[approved RDS upgrade](../docs/it-342.md#upgrade-an-existing-rds-database-to-migration-06).

Verify the new columns, tables, and grants before starting application
services. If a migration stopped partway through, inspect the current schema
before running any remaining statements. For Compose with email enabled,
provision the worker account before starting the worker.

### Set Up the Local Email Account

On a fresh Compose volume, the init hook sets up the worker when its password
is configured. An existing volume skips the hook. For an existing volume,
back it up and set `EMAIL_WORKER_DB_PASSWORD` to a 64-character hex password,
or keep the original password if the worker account already exists.

Follow the [database-only startup and socket check](#migration-06), keeping
the original root password. Apply migration 06 only if missing. Once MariaDB
accepts socket connections and the schema is ready, run the worker hook.

```bash
docker compose exec -T db bash /docker-entrypoint-initdb.d/02-email-worker.sh
```

Verify the worker grants before resuming writes. Rerun the hook to reapply
grants. It verifies the existing password before changing grants. If a fresh
init leaves the database unhealthy, check `docker compose logs db` and correct
the cause. Once the schema is present and the server accepts connections,
rerun the manual hook. The init failure marker keeps Compose unhealthy until
provisioning succeeds. Start the full stack using the
[matching email mode](../docs/operations.md#email-setup).
