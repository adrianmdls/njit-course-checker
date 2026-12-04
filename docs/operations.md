# Operations

Run the Compose commands from the project root after setting up
[`.env`](../README.md#quick-start). Keep the same Compose project name in every
mode. If you use `-p`, include it on each command. Leave `COMPOSE_FILE` and
`COMPOSE_PROFILES` unset when following these examples.

## Build and Start

Set `EMAIL_ENABLED=false` to run the app without email verification or delivery.

```bash
docker compose up -d --build --wait
```

Open <http://localhost:8080>. Use `localhost` so the browser origin matches
`APP_ORIGIN`. Express and the checker use service names on the Compose network.

## Email Setup

Set `EMAIL_ENABLED=true` and generate two separate values with
`openssl rand -hex 32`. Use them for `EMAIL_TOKEN_ENCRYPTION_KEY` and
`EMAIL_WORKER_DB_PASSWORD`. Keep the key stable for pending verification jobs.
If the worker account already exists, keep its database password.

MariaDB creates the worker account on a fresh volume when a worker password
is set. For a volume that already exists, follow
[Set Up the Local Email Account](../backend/README.md#set-up-the-local-email-account)
before starting the worker. Existing unverified users can sign in and request
a verification link.

### Mailpit

Keep `APP_ENV=development` and the Mailpit settings from `.env.example`.
Mailpit accepts mail at `mailpit:1025` on the internal network.

```bash
docker compose --profile email --profile mailpit up -d --build --wait
```

Register a disposable account and open <http://127.0.0.1:8025> for its
verification link. Mailpit captures messages locally. Its inbox is temporary.

### External SMTP

Set the sender, host, port, TLS mode, and credentials in `.env`. For example,
use these settings for Gmail with a dedicated sender and its app password.

```dotenv
EMAIL_FROM=<sender address>
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_TLS_MODE=starttls
SMTP_USER=<sender address>
SMTP_PASSWORD=<app password>
```

For SES, use the regional SMTP endpoint and credentials and a sender covered
by a verified identity. The SES sandbox restricts recipients to verified
addresses and the mailbox simulator. Use `starttls` or `implicit` as required
by your provider, with a DNS hostname. Use `none` only for development with
no SMTP credentials. Set both credential fields or leave both empty.

```bash
docker compose -f compose.yaml -f compose.smtp.yaml --profile email up -d --build --wait
```

The override gives the worker internet access. It does not filter traffic by
SMTP destination or port. SMTP credentials stay with the worker. Keep `.env`
private and use dummy values when sharing rendered Compose configuration.

To test SMTP without sending mail or processing jobs, run:

```bash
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

## Stop and Start

To pause and resume the email-disabled stack:

```bash
docker compose stop
docker compose start
```

For Mailpit or external SMTP, use the same files and profiles as startup.
After editing `.env`, run the matching `up` command so Compose can recreate
the affected services. A restart reuses the old environment.

For email-disabled mode, remove the containers with:

```bash
docker compose down
```

For Mailpit, stop the worker first. Wait for it to finish before taking down
the database and SMTP services.

```bash
docker compose --profile email --profile mailpit stop email-worker
docker compose --profile email --profile mailpit down
```

For external SMTP, use:

```bash
docker compose -f compose.yaml -f compose.smtp.yaml --profile email stop email-worker
docker compose -f compose.yaml -f compose.smtp.yaml --profile email down
```

The worker stops polling and gets up to 60 seconds to finish and close its
database connections. Compose allows 65 seconds before forcing it to stop.

### Switch Providers

Stop the outgoing worker and review pending jobs before running the outgoing
`down` command. Eligible pending jobs, including retries, can go out through
the new provider. Use a fresh disposable database for a delivery smoke test.

After shutdown, update `.env`, clear any conflicting shell overrides, and run
the new mode's startup command. To return to Mailpit, restore
`APP_ENV=development`, `EMAIL_FROM=course-checker@example.invalid`,
`SMTP_HOST=mailpit`, `SMTP_PORT=1025`, and `SMTP_TLS_MODE=none`. Clear
`SMTP_USER` and `SMTP_PASSWORD`. To turn email off, set `EMAIL_ENABLED=false`
and start the base stack. If you want outbox cleanup to continue, keep the
worker running with delivery disabled.

If an older checkout started Mailpit with the base stack, use the Mailpit
shutdown commands to remove it before switching.

## Persistent Data

MariaDB stores its data in the `mariadb_data` volume. The checker stores its
logs and rotation cursor in `data/`. Plain `docker compose down` keeps both.
**`docker compose down -v` deletes the database volume.**

For database access, backups, and schema changes, see
[Database and Migrations](../backend/README.md#database-and-migrations).

## Check Health and Logs

Use the flags for your mode with `docker compose ps -a` and
`docker compose logs --tail=100`. Use service names such as `backend`, `db`,
and `checker`.

```bash
curl -fsS http://localhost:8080/api/health
curl --fail-with-body http://localhost:8080/api/ready
tail -f data/checker.log
```

Use `/api/health` to check the database connection. Use `/api/ready` to check
the main database reads, whether MariaDB is writable, and worker health when
email is enabled. A schema or grant change can leave readiness green. Check
the backend startup logs and use `SHOW CREATE TABLE` and `SHOW GRANTS` from
an operator account when you suspect a mismatch. See
[Database Startup and Readiness](../backend/README.md#database-startup-and-readiness).

Check `data/checker.log` after a scheduled slot. Use `docker compose logs
checker` if the checker stops before it can write that file.

If the database is ready but email is unavailable, check the worker. These
commands use Mailpit. For external SMTP, use its files and profile with the
same `logs` and `exec` arguments.

```bash
docker compose --profile email --profile mailpit logs --tail=100 email-worker
docker compose --profile email --profile mailpit exec -T email-worker node -e \
  "fetch('http://127.0.0.1:3001/health').then(r => r.text()).then(console.log)"
```

To check the outbox before switching providers or during an outage, run this
with an account that can read `EmailOutbox`. Failed jobs remain until cleanup.

```sql
SELECT status, COUNT(*) AS total
FROM EmailOutbox
WHERE status IN ('pending', 'failed')
GROUP BY status;
```

## Configure the Checker

The Compose checker uses New York time. At `:00` and `:30` it takes the next
subject from the [department list](../src/departments.json) and checks each
configured term except pairs already on the watched schedule. At `:05`,
`:15`, `:25`, `:35`, `:45`, and `:55` it checks watched pairs in the configured
terms and department list. Multiple watches on one pair produce one check.
Removing the last watch returns the pair to regular rotation.

The two schedules take turns fetching, parsing, and saving results. Regular
work has priority between watched requests. The checker rechecks watch
membership before each fetch. `BANNER_REQUEST_DELAY` is the gap between the
end of a Banner request, including a failed request, and the next request.
The default and minimum are five seconds. A regular rotation takes about
41 hours if no slots are missed. Slow work can run past a tick. Missed ticks
are skipped.

### Banner Term Codes

Set `CHECKER_TERMS` to one or two distinct six-digit term strings in a JSON
array. Pick the terms you want to monitor.

```dotenv
CHECKER_TERMS='["202690","202710"]'
```

| Suffix | Term | Example |
|---|---|---|
| `10` | Spring | `202710` |
| `50` | Summer | `202750` |
| `90` | Fall | `202690` |
| `95` | Winter | `202695` |

Run the matching `up` command to apply term changes to the checker and search
dropdown. Old sections and watches stay in MariaDB. Reopen search after a sync
if the new term has no departments yet.

## If Data Stops Updating

1. Check `docker compose ps` and `data/checker.log` for the subject, term,
   and failed step.
2. Check `CHECKER_API_URL` and `CHECKER_API_TOKEN`. Use an HTTP(S) backend base
   URL without `/api` and the same nonblank bearer token on both services.
   For connection errors, check DNS, routing, and TLS. For `401`, `403`, or
   a message about unconfigured checker authentication, check the token and
   endpoint access. For other `503` responses, check backend health and logs.
3. If a watch is missing from priority checks, confirm its term is in
   `CHECKER_TERMS` and its subject is on the department list. With no watches,
   expect regular half-hour checks only.

A regular slot advances the cursor after it handles its terms, including
transient failures and skipped watched pairs. Invalid configuration or
rejected API access stops both schedules and preserves the cursor. Fix the
settings and recreate the checker. If a submission times out, Express may
still save it. Check the recorded department sync and section last-seen times.
See [Section Activity](development/section-activity.md).

### Cursor and Lock Recovery

`data/rotation.json` stores the next subject and last handled regular slot.
If it is corrupt or unreadable, the container can show `Up` with scheduling
halted. Look for `Scheduler halted` in the log.

1. Stop the checker with `docker compose stop checker` using the current
   mode's files and flags. Back up the cursor file and check its permissions.
2. Restore a good backup if you have one. To rebuild it, set `next_subject`
   to a code in `src/departments.json` and `last_slot` to a nonnegative Unix
   timestamp divisible by 1800. Use a known handled slot, or `0` if unknown.
   Using `0` can repeat some work.
3. Save and validate the replacement JSON in a separate file in `data/`,
   then rename it over `rotation.json`. Keep the backup. Run
   `docker compose start checker` and check the next regular slot.

Keep one checker running across hosts and data directories. If another
checker is using the directory, stop the extra process. The OS releases its
lock when it exits, even if `data/checker.lock` is still present. Do not
delete the lock file while the checker is running.

## IT 340 VM Deployment

The VM setup uses Nginx and React on the frontend VM, Express under systemd
on the backend VM, and MariaDB on the database VM. Some notes describe a
possible fourth VM for the checker. Confirm its actual placement and permitted
egress to Banner before the demo.

| VM | What to run | Network access |
|---|---|---|
| Frontend | Build React with Node.js 24 or newer. Serve `frontend/dist/` with host Nginx and forward `/api/` to the backend's private address on TCP 3000. | Allow the approved web entry point and management SSH. |
| Backend | Use Node.js 24 or newer, run `npm ci --omit=dev` in `backend/`, and run `node src/server.js` under `njit-backend.service` with a private environment file. | Allow frontend-to-backend TCP 3000 only from the frontend VM. Allow backend-to-database TCP 3306. |
| Database | Run MariaDB and bind it to its private address. Set up the schema and a host-restricted application account using [Database and Migrations](../backend/README.md#database-and-migrations). | Allow TCP 3306 only from the backend VM in the three-role setup. Keep administration on the approved management path. |

Attach the VMs to the approved private VLAN. Use the course's allowed NAT or
bridged path for the frontend and keep the backend and database private.
Set UFW rules by source before enabling UFW. Allow management SSH from the
approved network and deny other incoming traffic. Check the rules with
`sudo ufw status verbose`. Use the actual private DNS names or addresses on
the VMs. Docker service names and the container DNS resolver are for Compose.

Deploy the same reviewed revision across the VMs. For the frontend build, see
[Production Build](../frontend/README.md#production-build). Serve the SPA with
an `index.html` fallback and preserve the request path when forwarding
`/api/`. Terminate HTTPS at the trusted frontend proxy. When host Nginx terminates TLS, set `X-Forwarded-Proto` to `$scheme`
and overwrite `X-Forwarded-For` with the trusted client address. If TLS
terminates one hop earlier, trust forwarded values only from that proxy.
For the container template, `API_SCHEME=https` sets the forwarded protocol.
Allow 5 MiB on the checker snapshot route. Keep the internal checker routes off the public
entry point and reachable through an approved private path.

Set `APP_ENV=production`, the exact browser HTTPS URL in `APP_ORIGIN`,
`SESSION_SECRET`, and `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, and `DB_PASSWORD`. Use a
private CA bundle with `DB_TLS_CA_FILE` and a matching database DNS name
when using verified database TLS. Set the backend unit's `User` to a
dedicated service user, `WorkingDirectory` to the deployed `backend/`,
and `EnvironmentFile` to the private settings file. Use the installed
Node binary in `ExecStart`. Reload systemd after creating the unit.

```bash
# Frontend VM
sudo nginx -t
sudo systemctl reload nginx
# Backend VM
sudo systemctl daemon-reload
sudo systemctl enable --now njit-backend
sudo journalctl -u njit-backend -n 30 --no-pager
# Database VM
sudo systemctl status mariadb
sudo journalctl -u mariadb -n 30 --no-pager
```

Run one managed checker with persistent `data/`, a reachable private HTTPS
API URL, and the same token as Express. Use `CHECKER_TERMS`,
`BANNER_REQUEST_DELAY`, and `TZ=America/New_York`. Keep database credentials
out of the checker environment. The checker needs approved outbound HTTPS
to Banner and access to the internal API. If the API uses a private CA,
install its trust chain or point `REQUESTS_CA_BUNDLE` at the mounted bundle.
Check DNS and routing from the checker host and process environment.
From the frontend VM, check the backend's private `/api/health` on port
3000. From the backend VM, check the app login to MariaDB using its private
address. In a browser, open the HTTPS frontend origin and check
`/api/health` and `/api/ready` through Nginx.

For the final IT 340 demo, enable email verification and run the worker with
working SMTP. If the worker runs beside Express on the backend VM, use a
separate restricted database account and keep its health listener private.
Confirm permitted SMTP egress and verify the worker and backend settings in
[Email Verification](../backend/README.md#email-verification) and
[Email Worker](../backend/README.md#email-worker).

Show registration, verification, sign-in, search, a saved watch, and a
notification. Show the VLAN and UFW rules, Argon2id and parameterized SQL in
the application, and system and checker logs with secrets and personal data
omitted. Check a scheduled sync and compare its log with the section's
last-seen time in search.
