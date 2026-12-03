# Express backend

Express handles accounts, sessions, course search, watchlists, and Banner
ingestion. It uses a shared mysql2 connection pool for MariaDB. In Compose,
Nginx forwards `/api/` to `backend:3000`, which has no published host port.
See the [root README](../README.md#quick-start) to start the stack.

## API endpoints

| Method | Path | Request or result |
|---|---|---|
| GET | `/api/health` | Runs `SELECT 1`. Returns `200` when connected or `503` on failure. |
| GET | `/api/ready` | Deployment readiness. Returns `200` when application database checks pass and the enabled worker is ready, or `503` with a coarse database and email status. |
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

## Authentication and watchlists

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

Account Settings exposes two JSON mutations behind the same authentication and
email verification gate as the Account page. Send `X-Expected-User-Id` with the
displayed user's numeric ID on both routes.

| Endpoint | Body | Success |
|---|---|---|
| `POST /api/auth/change-password` | `currentPassword`, `newPassword`, `confirmNewPassword` | `200` with `{"session":"rotated"}` and a new cookie, or `{"session":"reauthenticate"}` if the change commits and the browser must sign in again |
| `POST /api/auth/delete-account` | `currentPassword` | `204` and a cleared cookie |

Both routes verify the current password and share a 15-minute budget of 20
requests per IP and five authenticated requests per account. Further requests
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
Notifications default to off for new watches. Both verified and unverified users
can save a preference for openings and closings. The checker prioritizes every
watched department and term regardless of the email preference.

## Course search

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

## Internal department synchronization

Send `Authorization: Bearer <CHECKER_API_TOKEN>` to either internal endpoint.
Express compares token digests with a timing-safe check before parsing JSON or
querying MariaDB. Keep the token private, separate from session credentials,
and out of browser code and logs. Both routes require HTTPS in production.

`GET /api/internal/sync/targets` returns distinct watched department/term pairs,
sorted by subject and term. Watches on inactive and unlinked sections count.
An empty watchlist across all users yields `{"targets":[]}`. Older checkers can
still send `?watched_only=true` and receive the same result. Other query values,
repeated parameters, and unknown keys return `400`. The Python checker filters
the pairs against its configured terms and department list and handles regular
rotation separately.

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
`sections`, and `status_changes`. See [section activity](../docs/development/section-activity.md).

New sections start at status revision `0`. The revision advances once for an
explicit status change or reactivation, including transitions involving
`CANCELLED`. An unchanged active observation or omission keeps its revision.

## Configuration

The defaults below apply in Compose unless marked otherwise.

| Variable | Purpose |
|---|---|
| `DB_HOST`, `DB_PORT` | MariaDB address (`db:3306`). A standalone backend requires the host and defaults the port to `3306`. |
| `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Required database name, login, and password. |
| `DB_TLS_CA_FILE` | Optional PEM CA file. Set to `/app/rds-ca.pem` in the backend image for `us-east-1` RDS and use the RDS endpoint DNS name as `DB_HOST`. Leave unset for local Compose. |
| `PORT` | Express port, default `3000`. |
| `APP_ENV` | Compose defaults to `development` for local HTTP. Use `production` for HTTPS. A standalone backend requires one of these values. |
| `APP_ORIGIN` | Required exact browser origin without a trailing slash. Compose defaults to `http://localhost:8080`. Production requires an HTTPS origin. |
| `SESSION_SECRET` | Required stable secret of at least 32 random bytes for signing cookies and deriving the session credential HMAC key. Changing it invalidates existing cookies. |
| `CHECKER_API_TOKEN` | Machine credential shared with the checker. An empty or unset token makes both internal routes return `503`. |
| `SEARCH_TERMS` | Search dropdown terms. Compose uses `CHECKER_TERMS`. ECS uses `checker_terms` when the checker service is enabled. |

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

`API_SCHEME` sets Nginx's forwarded protocol. Use `https` only behind real TLS
termination. The [ECS demo](../docs/cloud_infrastructure/aws-db-initialization.md)
and local Compose use HTTP for the direct checker connection. See the
[deployment checks](../docs/development/banner-smoke-test.md#deployment-network-and-tls)
for production.

### Email verification

Email is disabled by default (`EMAIL_ENABLED=false`). Registration still creates
an unverified account and returns `201` with `verification_email_queued: false`.
All verification POST endpoints return `503` to authenticated users while
disabled. This setting allows local development without verification or SMTP.
The final milestone deployment must set `EMAIL_ENABLED=true` and run the worker
with working SMTP.

With email enabled, successful login establishes a session for every account
with valid credentials. An unverified account can use `/api/auth/me`, verify
its email, request a new link, correct its address, and log out. Course and
watchlist endpoints return `403` with `{"error":"Email verification required","code":"EMAIL_VERIFICATION_REQUIRED"}`
for that session. Login and `/api/auth/me` include the boolean
`email_verification_required` on the user object. It is true when email is
enabled and the account is unverified. Public health and checker-token
authentication are independent of user verification.

To enable verification locally, set `EMAIL_ENABLED=true` and set
`EMAIL_TOKEN_ENCRYPTION_KEY` to 64 hex characters generated with
`openssl rand -hex 32`. Enabling verification with a missing or malformed key
prevents Express from starting. Keep the dedicated key stable across restarts and
share it with the delivery worker. Apply migration 06 first if the
local volume predates it. Express only needs the feature flag and encryption key
for email verification.

Registration saves the unverified account, the SHA-256 digest of a one-hour
verification token, and a pending outbox job in one transaction, then returns
`verification_email_queued: true`. Registration still requires a separate login.
The verification, resend, and correction endpoints require the expected user
ID header in addition to the JSON, session, and CSRF rules for auth mutations.
A successful verification atomically marks the
user verified, consumes the token, and cancels
and clears the payload of any pending job for that issuance. Login and `/me`
return the updated `email_verified` value. Resend and correction share a
one-minute per-account cooldown from the latest issuance and a limit of 10
requests per IP per minute. A successful `202` response includes
`verification_cooldown_ms`, the remaining account cooldown measured by
MariaDB. Login and `GET /api/auth/me` include the same field on unverified
users when verification is enabled, with `0` when the account cooldown is
inactive. Throttled requests return `429` with `Retry-After`. A `202` confirms
the outbox write. SMTP delivery happens asynchronously.
Both actions replace the token, cancel and scrub superseded
pending jobs, and queue a fresh link in one transaction. Correction updates
`Users.email` in that transaction and uses the existing unique email constraint.
An unverified account with an unsupported legacy address must correct it before
resending. A message already in flight at the time of correction may still
arrive, but the replaced link is invalid. The account remains unverified
until it confirms the new link.

The worker matches the job's deduplication key to the current token issuance,
checks the recipient and expiry, and verifies the decrypted token against the
stored SHA-256 digest. Both email versions link to
`<APP_ORIGIN>/verify-email#token=<base64url-token>`. The fragment stays in the
browser, outside ordinary HTTP access logs. The frontend removes the fragment
and keeps a short-lived continuation in the tab's session storage through
login and confirmation. After the user confirms, it submits `{"token":"..."}`
to `POST /api/auth/verify-email` with the CSRF and expected-account headers.
Wrong-account, expired, superseded, and previously used links all
receive the same `400` response.

### Course notifications

With `EMAIL_ENABLED=true`, department sync queues one pending
`course_availability` job per opted-in watch with a verified email address when
a previously active section changes from `CLOSED` to `OPEN` or `OPEN` to
`CLOSED`. First observations, unchanged or omitted sections, reactivations, and
transitions involving `CANCELLED` create no jobs. Status updates, revisions, and
queue inserts commit together. Jobs become available immediately and expire
after one hour, using MariaDB's UTC clock.

The payload contains exactly these fields.

| Field | Value |
|---|---|
| `watchlist_id` | Numeric ID of the watchlist entry. |
| `section_id` | Numeric ID of the section. |
| `status_revision` | Base-10 string for the unsigned section revision. |
| `status` | New section status, `OPEN` or `CLOSED`. |
| `recipient_email_sha256` | Lowercase hex SHA-256 of the stored email address as UTF-8. |

The deduplication key is the binary SHA-256 of the UTF-8 prefix
`course_availability:v1`, one NUL byte, and the decimal
`<section_id>:<status_revision>:<watchlist_id>` tuple. The outbox unique key
preserves one job per watch and revision, including when a job is terminal.

Opting out or deleting a watch cancels its pending course notification jobs,
clears their payloads, and records `finished_at` and `notifications_disabled`
or `watch_deleted` in `last_error_code`. This commits with the watch change.
Sync holds a shared watch lock until its jobs commit. If opt-out or deletion
commits first, sync skips that watch. If sync commits first, the watch mutation
cancels the new jobs. Re-enabling only affects future transitions. Accepted jobs
and jobs for other watches or verification retain their existing state.

The worker checks the watch, preference, current verified email fingerprint,
section activity, status, and revision. A newer observation can make a queued
job stale before it is sent. Course emails include the watchlist link and a
reminder that availability may change.

### Database startup and readiness

Express validates the application schema and account before opening its HTTP
listener. The probes check writable mode, columns, InnoDB tables, key constraints, and required
write privileges using `EXPLAIN` without executing writes. Migration 06 includes
schema used by department sync and watchlists even when delivery is disabled.
With email enabled, the probes also require the verification and outbox writes.
If startup fails, check the named table or operation in the backend log and
repair the migration or restore the documented grants as a database operator.
The backend does not apply migrations or grant permissions.

MariaDB 10.11 can filter constraint rows out of `information_schema.TABLE_CONSTRAINTS`
for the scoped application account. Runtime readiness uses `SHOW CREATE TABLE`
with the existing grants to check the named migration 06 `CHECK` constraints
and both email tables' `user_id` foreign keys to `Users.id` with `ON DELETE CASCADE`.
These are targeted readiness checks. Use a privileged check of the full table
definitions when reviewing a migration or comparing an upgraded schema with a
trusted fresh schema.

`/api/health` remains the Compose liveness check. `/api/ready` rechecks the
database and reports enabled email as unavailable if the worker cannot be
reached or reports an unhealthy state. A delivery outage leaves the app
available for sign-in, existing verification links, and queueing new requests.
Registration and the verification page show delay guidance while delivery
is unavailable. Readiness caches database results for 10 seconds and worker
results for five seconds.

### Email worker

Run `node src/email-worker.js` as a standalone process. It shares the backend
image and database TLS settings. A dedicated MariaDB
connection owns the `njit:email-worker:<DB_NAME>` advisory lock for the life of
the worker. A second worker exits successfully without consuming jobs. Connection
or lock loss stops the worker. SIGTERM and SIGINT stop polling and allow up to
60 seconds for in-flight work and database shutdown.

The worker validates its read and write privileges before processing, monitors
database lock ownership and loop progress, and checks SMTP connectivity,
TLS and authentication without sending an email. It repeats the SMTP check
and samples queue counts every 15 seconds while the loop is making progress.
The private `GET /health` endpoint reports `ready`, `disabled`, `unavailable`,
`stopping`, or `smtp_unavailable` and aggregate pending and failed job counts.
Failed counts cover retained jobs. Health returns `503` during startup, shutdown,
stalled polling, or SMTP failure. Ordinary send attempts keep their existing
backoff and deadlines. Health probes consume no delivery attempts.

Health defaults to `127.0.0.1:3001` for colocated processes such as systemd
services. Configure `EMAIL_WORKER_HEALTH_HOST` and `EMAIL_WORKER_HEALTH_PORT`
on the worker and `EMAIL_WORKER_HEALTH_URL` on Express when they run on
separate hosts or tasks. Keep this listener private. Compose connects Express
and the worker over an internal network and publishes no worker port. Its
worker health check uses the same endpoint. SMTP configuration and credentials
stay in the worker environment.

The worker checks for the oldest due job every five seconds when idle and drains
additional due jobs sequentially. It records the attempt and schedules a retry
five minutes later, capped at the job's deadline, before contacting SMTP. Transient
failures can retry up to three attempts. Permanent failures and exhausted jobs
fail, and expired or ineligible jobs cancel. An acceptance means the SMTP server
accepted the message. Terminal writes clear `payload`, set `finished_at`, and only
apply to pending jobs. The worker logs event names, job IDs, counts, and fixed
codes without message or recipient data.

At startup and once per minute the worker cancels expired pending jobs, deletes
expired verification tokens, and deletes terminal jobs at least 14 days old.
Each cleanup statement handles at most 100 rows per pass. A running worker
with `EMAIL_ENABLED=false` continues cleanup without consuming attempts.

An opt-out can race with an SMTP send already in flight. A crash or lock loss
around SMTP acceptance can leave a job pending even if the server accepted it.
A restarted worker can retry that job if it has time and attempts left, which
makes duplicate delivery possible.

### Shared email module

The sending process loads `require('./src/email')` and calls `createMailer()`
once at startup to validate its environment and create a reusable non-pooled
transport. It can pass an environment object to `createMailer(env)` for tests
or explicit configuration. Express starts without loading the mailer, and
constructing a mailer opens no connection. Keep SMTP settings and credentials
in the sending process's environment.

| Variable | Purpose |
|---|---|
| `EMAIL_ENABLED` | `true` enables SMTP. Omit it or use `false` to disable SMTP and skip validation of the other email settings. |
| `EMAIL_FROM` | Required fixed sender. Use a single bare ASCII mailbox such as `alerts@example.invalid`. |
| `SMTP_HOST` | Required server hostname. TLS modes require a DNS hostname for certificate verification. |
| `SMTP_PORT` | Required integer from 1 through 65535. |
| `SMTP_TLS_MODE` | Required. `starttls` requires an upgrade, `implicit` starts with TLS, and `none` allows unauthenticated plaintext only with `APP_ENV=development`. |
| `SMTP_USER`, `SMTP_PASSWORD` | Provide both for authenticated SMTP over TLS, or omit both for unauthenticated SMTP. |

- `send({ to, subject, text, html? })` accepts one bare ASCII recipient, a
  single-line subject, a plain-text string, and an optional HTML string. It
  resolves to `{ status: 'accepted' }` after SMTP accepts the message for
  delivery. SMTP acceptance can still be followed by a bounce or filtering.
- `verify()` explicitly tests connectivity and any configured authentication.
  It resolves to `{ status: 'verified' }` without sending a message.
- Both methods resolve to `{ status: 'disabled' }` when email is disabled and
  reject on failure with a sanitized `Error` containing a `code` and a
  `retryable` boolean. The worker uses these fields to decide whether to retry.

### Run email locally

From the repository root, generate two different secrets and set the matching
entries in your local `.env`. Keep the keys stable across restarts.

```sh
openssl rand -hex 32 # EMAIL_TOKEN_ENCRYPTION_KEY
openssl rand -hex 32 # EMAIL_WORKER_DB_PASSWORD
```

Set `EMAIL_ENABLED=true` and keep the Mailpit defaults from `.env.example`.
On a fresh volume, MariaDB runs `01-schema.sql` and then `02-email-worker.sh`
to provision the local worker account automatically when a worker password is
configured. Enabling email requires that password. With email disabled and no
worker password, a fresh database starts without the worker account.
Use the [upgrade instructions](#upgrade-an-existing-local-database) for a volume
that has already been initialized.

```sh
docker compose --profile email --profile mailpit up -d --build --wait
docker compose --profile email --profile mailpit logs -f email-worker
open http://127.0.0.1:8025
```

The worker joins private MariaDB and SMTP networks with no published ports.
Express stays on the app network and receives the shared feature flag and token
encryption key. Mailpit accepts SMTP at `mailpit:1025`, exposes its inbox on host
loopback, and keeps relay and forwarding disabled.

To return to the email-disabled stack, follow the shutdown commands for your
current mode, set `EMAIL_ENABLED=false`, and start the base stack.
[Operations](../docs/operations.md#running-the-stack) lists the commands. To
keep outbox cleanup running with delivery disabled, set `EMAIL_ENABLED=false`
and rerun the startup command for your current SMTP mode.

Register a test account at `http://localhost:8080` to see **Verify your NJIT
Course Checker email**. Sample course subject lines are **NJIT course section
opened** and **NJIT course section closed**. A sample opening includes
`Course: CS 100`, `CRN: 12345`, `Status: Open`, `Available seats: 2`, and a link
to `/dashboard`. The disposable integration test generates all three messages
using synthetic data and checks what Mailpit received.

```sh
python3 -B tests/integration/test_pipeline.py PipelineTests.test_mailpit_standalone_worker_delivery
python3 -B tests/integration/test_pipeline.py ApplicationComposeEmailTests
python3 -B tests/integration/test_local_email_initialization.py
python3 -B tests/integration/test_email_verification_browser.py
```

The browser test requires Node.js 24 or newer and Chrome or Chromium. Set
`CHROME_BIN` if the browser is outside the default macOS Chrome path.

#### Use external SMTP

Keep `EMAIL_ENABLED=true` and the same token encryption key and worker database
password. For Gmail, set these values in your private `.env`.

```dotenv
EMAIL_FROM=<dedicated Gmail address>
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_TLS_MODE=starttls
SMTP_USER=<dedicated Gmail address>
SMTP_PASSWORD=<Gmail app password>
```

For Amazon SES, use the regional SMTP endpoint and regional SMTP credentials
with the same port and TLS mode. Set `EMAIL_FROM` to an address covered by a
verified SES identity in that region. The SES sandbox limits delivery to
verified recipients and the mailbox simulator. [Gmail SMTP settings](https://knowledge.workspace.google.com/admin/gmail/send-email-from-a-printer-scanner-or-app) · [Amazon SES SMTP settings](https://docs.aws.amazon.com/ses/latest/dg/send-using-smtp-programmatically.html) · [Amazon SES verified identities](https://docs.aws.amazon.com/ses/latest/dg/verify-addresses-and-domains.html)

```sh
docker compose -f compose.yaml -f compose.smtp.yaml --profile email up -d --build --wait
```

The override adds the `email-egress` bridge to the worker. Mailpit starts with
the `mailpit` profile or when explicitly targeted. The bridge permits general
internet connectivity. It applies no SMTP destination or port filtering.
The worker reaches MariaDB over `email-db` and has no published ports. Only the
worker receives SMTP credentials. Keep `.env` private and use dummy credentials
when sharing rendered Compose config.

To check the external connection before starting the worker, run the mailer's
`verify()` method in a one-off container. It checks DNS, TLS, and authentication
without processing the outbox or sending a message.

```sh
docker compose -f compose.yaml -f compose.smtp.yaml --profile email \
  run --rm --no-deps --build -T email-worker node -e '
    Promise.resolve().then(() => require("./src/email")().verify())
      .then(({ status }) => {
        console.log(status);
        if (status !== "verified") process.exitCode = 1;
      })
      .catch(error => {
        console.error(error.code ?? "EMAIL_CONFIGURATION_ERROR");
        process.exitCode = 1;
      });'
```

#### Switch providers

Stop the worker before taking down the stack. It can finish an in-flight SMTP
delivery during shutdown. Once it stops, review pending outbox jobs before
starting the new worker. The new provider can deliver eligible pending jobs,
including scheduled retries and jobs queued during the switch. Use a fresh
disposable database for a delivery smoke test.

Use the same Compose project for both modes. Wait for each command to succeed
before continuing. Plain `down` retains the MariaDB volume. The app is offline
until the new stack starts, and Mailpit's temporary inbox is cleared at shutdown.

To switch from Mailpit to external SMTP, shut down the Mailpit stack first.

```sh
docker compose --profile email --profile mailpit stop email-worker
# Review pending outbox jobs.
docker compose --profile email --profile mailpit down
# Set the external SMTP values in .env and clear conflicting shell overrides.
docker compose -f compose.yaml -f compose.smtp.yaml --profile email up -d --build --wait
```

To switch back, restore `EMAIL_FROM=course-checker@example.invalid`, `SMTP_HOST=mailpit`,
`SMTP_PORT=1025`, `SMTP_TLS_MODE=none`, empty `SMTP_USER` and `SMTP_PASSWORD`,
and `APP_ENV=development` at the indicated step.

```sh
docker compose -f compose.yaml -f compose.smtp.yaml --profile email stop email-worker
# Review pending outbox jobs.
docker compose -f compose.yaml -f compose.smtp.yaml --profile email down
# Restore the Mailpit values in .env and clear any shell overrides for them.
docker compose --profile email --profile mailpit up -d --build --wait
```

For an external-to-external change, use the external stop, down, and startup
commands with the new provider settings.

#### Upgrade an existing local database

Set `EMAIL_ENABLED=true` and the two secrets in `.env`. If the worker account
already exists, use its original database password. Compose maps the host
`DB_ROOT_PASSWORD` to `MARIADB_ROOT_PASSWORD` inside the `db` container.
MariaDB skips initialization hooks on existing volumes.

Back up the database and pause writers. Apply migration 06 once if it is
missing. If the migration was partly applied, inspect the schema before
resuming. Then run the worker provisioning hook manually and restart the stack.
The commands below use Mailpit. If the stack uses external SMTP, use its
Compose files and profile for the worker stop and final startup.

```sh
docker compose --profile email --profile mailpit stop checker backend email-worker
docker compose up -d --wait db
# Run the next command only if migration 06 has not been applied.
docker compose exec -T db bash -c \
  'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb --protocol=socket --user=root njit_course_checker' \
  < database/migrations/06-email-outbox.sql
docker compose exec -T db bash /docker-entrypoint-initdb.d/02-email-worker.sh
docker compose --profile email --profile mailpit up -d --build --wait
```

To reapply the grants on an upgraded volume, run the provisioning command
again. It checks the password before applying grants and leaves the existing
password intact. If fresh provisioning fails after MariaDB writes its system
tables, check `docker compose logs db`. Use `docker compose up -d db` if the
database is stopped. It stays unhealthy until the manual provisioning command
succeeds.

## Database and migrations

MariaDB initializes a fresh volume from [01-schema.sql](../database/init/01-schema.sql).
For an existing volume, back up the database, inspect the schema, and apply
only missing migrations to `njit_course_checker` before starting the backend.

- [001-sessions.sql](../database/migrations/001-sessions.sql) creates the session
  table. Express checks for it on startup.
- [02-course-catalog.sql](../database/migrations/02-course-catalog.sql) adds
  `Courses` and links sections to the catalog. Inspect the schema first if
  `Sections.course_id` already exists.
- [03-cancelled-status.sql](../database/migrations/03-cancelled-status.sql)
  adds the `CANCELLED` section status.
- [04-section-activity.sql](../database/migrations/04-section-activity.sql)
  adds `Sections.is_active`. Follow the
  [activity migration instructions](../docs/development/section-activity.md#existing-volume-migration-manual-not-applied-by-this-change).
- [05-remove-snapshot-generation.sql](../database/migrations/05-remove-snapshot-generation.sql)
  is an optional, forward-only cleanup for experimental columns. Follow the
  [generation cleanup guide](../docs/development/snapshot-generation-cleanup.md#manual-migration-of-an-existing-volume).
- [06-email-outbox.sql](../database/migrations/06-email-outbox.sql) adds the
  verification and outbox tables, a default-off watch preference, and a
  section revision initialized to zero. Existing users, watches, and sections
  keep their data. Fresh volumes already have this schema.

For an existing Docker Compose volume or Ubuntu database, back up the
database and pause writers before applying migration 06 once to
`njit_course_checker`. Verify the columns and tables afterward. MariaDB DDL
commits statement by statement. If the migration stops partway through,
inspect the applied changes before resuming. An application rollback can
leave the additive schema in place.

The AWS initializer accepts the new schema on an empty database or with a
matching fingerprint. Existing RDS databases keep the old fingerprint and
need a separate deployment migration. That deployment should back up and
verify the old schema, apply migration 06, then compare the result with a
trusted fresh schema before updating the fingerprint. The normal initializer
continues to reject mismatches.

For a matching schema, the AWS initializer allows `njit_app` to update
`Users.email`, `Users.email_verified`, `Users.password_hash`, and
`Watchlists.notifications_enabled` on their respective tables, delete from
`Users`, read and write `EmailVerificationTokens`
(including consumed-token deletion), and select, insert, and update
`EmailOutbox`. It still rejects privileges outside the allowlist.

On an existing RDS deployment with the matching schema, publish and run the
updated initializer task before rolling out Account Settings. It adds
`UPDATE (password_hash)` and `DELETE` on `Users` to `njit_app` using the existing
schema fingerprint. The Compose app account already has these permissions.
Follow the [AWS initializer guide](../docs/cloud_infrastructure/aws-db-initialization.md)
for task deployment and verification.

The worker uses `njit_email_worker` with the reviewed
[worker grants](../database/email-worker-grants.sql). It reads the required
outbox, token, user, watchlist, section, and course columns, updates only outbox
delivery fields, and deletes expired tokens and retained jobs. MariaDB grants
`DELETE` by table, while the worker statements restrict the rows affected. The
account has no password-hash or session access. For a future AWS rollout,
provision this identity separately with `REQUIRE SSL`, apply the same grant SQL,
and supply the worker's own password and `DB_TLS_CA_FILE`. The existing strict
AWS application initializer continues to provision and validate `njit_app`.

## Tests

Use Node.js 24 or newer. From the repository root, install dependencies and
run the backend suite without MariaDB.

```sh
npm ci --prefix backend
env -u TEST_DB_PORT -u TEST_DB_HOST -u TEST_DB_PASSWORD npm test --prefix backend
```

The database tests skip when `TEST_DB_PORT` is unset. To include them, run this
from the repository root. It creates a fresh MariaDB with test-only credentials
and gives the test container access through its network namespace, with no
published database port.

```sh
(
  set -eu
  docker build -t njit-backend-test backend
  test_db=$(docker run -d --rm --network none --tmpfs /var/lib/mysql \
    -e MARIADB_ROOT_PASSWORD=test-only-password \
    -e MARIADB_DATABASE=njit_course_checker mariadb:lts)
  trap 'docker rm -f "$test_db" >/dev/null 2>&1 || true' EXIT

  attempts=0
  until docker exec "$test_db" healthcheck.sh --connect --innodb_initialized; do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 90 ]; then exit 1; fi
    sleep 1
  done

  docker run --rm --network "container:$test_db" \
    -e TEST_DB_HOST=127.0.0.1 -e TEST_DB_PORT=3306 \
    -e TEST_DB_PASSWORD=test-only-password \
    -v "$PWD/backend/test:/app/test:ro" -v "$PWD/database:/database:ro" \
    -v "$PWD/infrastructure/db-initializer:/infrastructure/db-initializer:ro" \
    njit-backend-test sh -c 'node --test --test-concurrency=1 test/*.test.cjs'
)
```

To run the TLS integration cases, point `TEST_DB_HOST` and `TEST_DB_PORT` at a
disposable MariaDB server with a TLS certificate matching that hostname. Set
`TEST_DB_TLS_CA_FILE` to its CA and `TEST_DB_TLS_WRONG_HOST` to a second DNS
name for the same server that the certificate does not cover. The fixture must
accept plaintext so the tests can verify that failed TLS does not fall back.
Run `node --test backend/test/db-tls.test.cjs` from the repository root.

Never point these tests at an application database. They create and delete
test schemas and rows and install a failure trigger. Run them serially because
MariaDB advisory locks are shared across schemas. The
[Banner smoke-test guide](../docs/development/banner-smoke-test.md#disposable-automated-verification)
covers the cross-service pipeline and optional Chrome tests.
