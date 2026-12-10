# NJIT Course Availability Checker

[![Live Website](https://img.shields.io/badge/Live_Website-Course_Checker-red?style=for-the-badge)](https://coursechecker.adrianmds.com)
[![Release](https://img.shields.io/github/v/release/adrianmdls/njit-course-checker?style=for-the-badge)](https://github.com/adrianmdls/njit-course-checker/releases/latest)

A self-hosted web application for monitoring NJIT course availability.
Search by term and department, check section availability and seat counts,
and save sections to a personal watchlist. The checker periodically syncs
with NJIT Banner. When email is enabled, users must verify their email address
before using course search and watchlists. Users can enable Notify for watched
sections to get an email when a section opens or closes.

## Project Structure

```text
njit-course-checker/
├── frontend/        React and Nginx
├── backend/         Express API and email worker
├── src/             Python checker
├── database/        MariaDB schema and migrations
├── infrastructure/  Terraform and the AWS database initializer
└── docs/            Operations, testing, and course deployments
```

## Application Behavior

Nginx serves React and sends API requests to Express. The Python checker gets
department results from NJIT Banner and sends them to Express. Express saves
the results in MariaDB, where the app also keeps accounts and watchlists.

The checker rotates through departments and checks watched departments more
often. Search uses saved results. If Banner leaves out a section, the app keeps
its last known status and watchlist entries. Check the last-seen time when a
result looks out of date.

## Quick Start

Install Git and Docker with Compose. Docker needs internet access to build the
images, and the checker needs access to Banner.

```bash
git clone https://github.com/adrianmdls/njit-course-checker.git
cd njit-course-checker
cp .env.example .env
```

In `.env`, set different values for `DB_ROOT_PASSWORD` and `DB_PASSWORD`.
Run `openssl rand -hex 32` separately for `SESSION_SECRET` and
`CHECKER_API_TOKEN`. Keep `.env` private and reuse the same secrets on restart.
Set `CHECKER_TERMS` to one or two [Banner terms](docs/operations.md#banner-term-codes)
and leave `EMAIL_ENABLED=false` for this setup.

```bash
docker compose up -d --build --wait
```

Open <http://localhost:8080>, register, and sign in. Search departments appear
as the checker saves sections. MariaDB initializes a fresh volume automatically.
If you are reusing a database, back it up and check the
[migrations](backend/README.md#database-and-migrations) before starting.

For a production Compose deployment, follow the
[production setup](docs/operations.md#production-compose) for the checker
network and certificates. For AWS restoration, use the
[runtime operations guide](infrastructure/terraform/README.md).

## Documentation

### Application

- [Operations](docs/operations.md) covers Docker Compose, configuration, email setup, logging, and troubleshooting.
- [Testing](docs/testing.md) covers unit, integration, browser, and database checks.
- [Backend](backend/README.md) covers the API, authentication, database, and email services.
- [Frontend](frontend/README.md) covers React development and production builds.

### Academic Deployments

The academic guides record the configurations and validation used during the
demonstrations. Current release controls are documented in the operations
guides above.

- [IT 340](docs/it-340.md) covers the VM deployment, networking, security, and logging.
- [IT 342](docs/it-342.md) covers the AWS deployment, infrastructure, and recorded validation.
