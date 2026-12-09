# Testing

Run the tests from the project root. Use disposable databases for the database
tests. They create and remove test schemas, change rows, and install a test
trigger.

## Quick Checks

Use Python 3 on a Unix-like system. Install the checker dependencies in a
virtual environment.

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python -B -m unittest discover -s tests -p 'test_*.py' -v
```

Use Node.js 24 or newer for the backend and frontend checks.

```bash
npm ci --prefix backend
env -u TEST_DB_PORT -u TEST_DB_HOST -u TEST_DB_PASSWORD -u TEST_DB_TLS_CA_FILE \
  npm test --prefix backend
npm ci --prefix frontend
npm test --prefix frontend
npm run lint --prefix frontend
npm run build --prefix frontend
```

The backend command skips tests that need MariaDB. For the full suite, use
the serial backend command below. It includes the database-free checks.

## Backend Tests with MariaDB

Run the backend suite serially because MariaDB advisory locks are shared
across schemas. This command uses Docker, a temporary database with test-only
credentials, and no published database port.

```bash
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

## Application Integration Tests

Install Docker with Compose and use Python 3 on the host. Docker needs internet
access to pull images and install packages during builds.

```bash
python3 -B tests/integration/test_pipeline.py
```

The runner ignores the app's `.env` and uses
[saved Banner fixtures](../tests/fixtures/banner-snapshots.json). It starts
a separate Compose project with a temporary MariaDB database and loopback
frontend port. It covers scheduled ingestion, omitted rows, rollback, the
5 MiB ingestion limit, search, watches, and Compose wiring, including Mailpit
and SMTP configuration. The checker fixture uses the API with no direct
database connection.

The pipeline, database provisioning, and verification browser suites use
unique Compose projects and image tags. Cleanup checks ownership before
removing containers, networks, volumes, and locally built fixture images.
It runs after successful tests and after setup errors. Pulled base images
and Docker build cache remain available for later runs.

Run the cleanup regression with Docker Compose and the `mariadb:lts` image
available locally.

```bash
python3 -B tests/integration/test_docker_fixture.py
```

## Browser Tests

Install Node.js 24 or newer and Chrome or Chromium. Set `CHROME_BIN` if the
browser is outside the default macOS Chrome path. Use Docker Compose with
support for `!reset` and `!override` for the browser suites.

```bash
RUN_BROWSER_TESTS=1 python3 -B tests/integration/test_pipeline.py
```

This runs the ordinary pipeline and opens the built app in Chrome to check
search, watchlists, sign-in, session expiry, and recovery after a database
outage. The [auth override](../tests/integration/auth-compose.yaml) keeps
the temporary database mounted through its restart. The runner removes the
temporary data and browser profiles.

To run just the sign-in lifecycle:

```bash
RUN_BROWSER_TESTS=1 python3 -B tests/integration/test_pipeline.py \
  PipelineTests.test_disposable_authentication_browser_lifecycle
```

## Production Compose Checker

Run the production overlay with a disposable database and temporary certificates.
This requires OpenSSL and Docker Compose with support for `interface_name`.

```bash
python3 -B tests/integration/test_production_compose.py
```

## Email Tests

Run the local database provisioning suite with Docker Compose and host Python 3.

```bash
python3 -B tests/integration/test_local_email_initialization.py
```

This checks fresh worker grants, existing-volume setup, and recovery after
a failed initialization.

Use the [browser prerequisites](#browser-tests) for the separate verification
browser suite. Its stale-worker check reads `backend/src/email-worker.js`
from Git revision `47207fd54952cea65b4d7a1e8330426716132789`. If a shallow clone lacks
it, fetch the history that contains that revision first.

```bash
python3 -B tests/integration/test_email_verification_browser.py
```

The test uses its own [Compose override](../tests/integration/email-browser-compose.yaml),
Mailpit, disposable accounts, and a temporary database. It covers
the verification link, restricted access before confirmation, and delivery
of a course notification.

## Live MariaDB TLS

Use a disposable MariaDB server with a certificate that matches its DNS
hostname. The same server must also answer to a second DNS name outside the
certificate and allow plaintext for the no-fallback check. The test logs in
as the fixture's `root` user.

Set `TEST_DB_HOST`, `TEST_DB_PORT`, `TEST_DB_TLS_CA_FILE`, and
`TEST_DB_TLS_WRONG_HOST` for that fixture. Set `TEST_DB_PASSWORD` if the
fixture uses a password other than `test-only-password`.

```bash
node --test backend/test/db-tls.test.cjs
```

Without `TEST_DB_TLS_CA_FILE`, the live case skips.

## Full Test Suite

1. Run the Python and frontend checks, including lint and build.
2. Run the serial backend suite against disposable MariaDB. This step is
   required for the standalone backend tests for migrations, the initializer,
   and sessions.
3. Run the cleanup regression and the pipeline once with Chrome. The Chrome
   run includes the ordinary pipeline.
4. Run the database provisioning and email verification browser tests.
5. Run the live TLS test separately when the disposable fixture is available.
