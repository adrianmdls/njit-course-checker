# NJIT Course Availability Checker

An IT 610 project for checking NJIT course availability. Create an account to
search for sections by term and department, check seat counts and status, and
save sections to your watchlist. The Notify toggle saves your preference for
section openings and closings. A separate, opt-in worker delivers verification
and course emails. Receiving course notifications requires a verified address.
When email is enabled, users must verify their address before accessing the
dashboard, course search, or watchlists.

## How it works

The local stack runs in four Docker Compose services. Nginx serves the React
frontend and forwards API calls to Express, which handles accounts, course
search, and watchlists using MariaDB. The Python checker fetches department
results from NJIT Banner, parses the sections, and posts a snapshot to Express
with a separate API token. Express validates and saves each snapshot in a
transaction.

## Banner department synchronization

The checker rotates through departments at :00 and :30. Every ten minutes
starting at :05, it checks department and term pairs that have at least one
watched section. A watched pair uses the priority schedule while it has watches.
Regular rotation continues when watchlists are empty.

Set `CHECKER_TERMS` to one or two current Banner terms. Compose uses those
same terms for the search dropdown. Search reads saved sections from MariaDB
and never triggers a Banner request.

Only sections that appear in a snapshot get updated. If Banner omits a section,
its last recorded status, last-seen time, and any watches are kept. An empty
snapshot also leaves section records intact. Older availability can go stale,
so check the section's last-seen time. Run one checker deployment at a time to
keep snapshots in order. See [Operations](docs/operations.md#scheduling-and-monitoring).

## Quick start

You need Git, Docker with Compose, and internet access to build the images and
reach Banner.

1. Clone the repo. For a fresh checkout, copy the environment template.

   ```sh
   git clone https://github.com/adrianmdls/njit-course-checker.git
   cd njit-course-checker
   cp .env.example .env
   ```

2. In `.env`, set different values for `DB_ROOT_PASSWORD` and `DB_PASSWORD`.
   Generate separate values for `SESSION_SECRET` and `CHECKER_API_TOKEN` by
   running `openssl rand -hex 32` once for each. Keep `.env` private and keep
   the session secret stable across restarts.

   Set `CHECKER_TERMS` to the terms you want to monitor, for example
   `CHECKER_TERMS='["202690","202710"]'`. See the
   [term code table](docs/operations.md#banner-term-codes). Keep the template's
   HTTP settings for local development. Production requires HTTPS.

3. Build and start the stack with the template's `EMAIL_ENABLED=false`.

   ```sh
   docker compose up -d --build --wait
   ```

   Open <http://localhost:8080>, register, and log in. Use `localhost` so the
   browser origin matches `APP_ORIGIN`. Departments appear in search as the
   checker saves data for them.

MariaDB initializes a fresh volume automatically. For an existing volume, back
up the database and [apply only missing migrations](backend/README.md#database-and-migrations).
Keep the MariaDB volume and the checker's `data/` directory. See
[Operations](docs/operations.md) for service commands, logs, and troubleshooting.

To enable email on a fresh volume, set the email variables before starting
Compose. For local Mailpit, pass `--profile email --profile mailpit`. For
external SMTP, load the SMTP override and use the `email` profile. MariaDB
provisions the worker account during initialization. Existing volumes use a
manual migration and provisioning step.
See the [local email setup](backend/README.md#run-email-locally) and [upgrade instructions](backend/README.md#upgrade-an-existing-local-database).

The final milestone deployment must set `EMAIL_ENABLED=true` and run the email
worker with working SMTP delivery. For local development without SMTP,
`EMAIL_ENABLED=false` bypasses the verification requirement. Existing
unverified accounts must verify when email is enabled. They can request a link
after signing in.

## Documentation

- [Email delivery](backend/README.md#run-email-locally) covers Mailpit, external SMTP, and switching providers.
- [Backend](backend/README.md) covers the API, database, and configuration.
- [Frontend](frontend/README.md) covers local React development.
- The [Banner smoke-test guide](docs/development/banner-smoke-test.md) covers
  disposable integration tests and deployment checks.

Earlier implementation notes cover [Banner ingestion](docs/development/phase-1-sync.md),
[scheduling](docs/development/phase-2-sync.md), and
[persistent watchlists](docs/development/phase-3-watchlists.md).

Terraform defines the AWS network, private RDS MariaDB instance, and ECS Fargate
services for the frontend, backend, and Python checker. The checker submits
snapshots to the backend over the private VPC connection. See the
[Terraform runtime guide](infrastructure/terraform/README.md),
[AWS deployment and HTTP demo guide](docs/cloud_infrastructure/aws-db-initialization.md),
and [IT 342 architecture diagram](docs/cloud_infrastructure/IT%20342%20Architecture%20Diagram.drawio).
