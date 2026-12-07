# NJIT Course Availability Checker

A web application for checking NJIT course availability. The IT 342 deployment
runs on AWS ECS Fargate. Search for sections by
term and department, check seat counts, and save sections to your watchlist.
Turn on Notify for a watched section to get an email when it opens or closes.
With email enabled, verify your address before using search or watchlists.

## Project Structure

```text
njit-course-checker/
├── frontend/        React and Nginx
├── backend/         Express API and email worker
├── src/             Python checker
├── database/        MariaDB schema and migrations
├── infrastructure/  Terraform and the AWS database initializer
└── docs/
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

## Documentation

- [Local Operations](docs/operations.md) covers Compose, [Mailpit and external SMTP](docs/operations.md#email-setup), logs, and troubleshooting.
- [IT 340 VM Deployment](docs/operations.md#it-340-vm-deployment) covers the three VM roles, network setup, and demo.
- [IT 342 AWS Deployment](docs/cloud_infrastructure/aws-db-initialization.md) covers installation and restoration. The [architecture diagram](docs/cloud_infrastructure/IT%20342%20Architecture%20Diagram.drawio) shows the deployed environment, and the [milestone audit](docs/cloud_infrastructure/aws-db-initialization.md#milestone-3-rubric-audit) maps the rubric to the recorded results.
- [Testing](docs/development/banner-smoke-test.md) covers quick checks and the full test suite.
- [Backend](backend/README.md) and [Frontend](frontend/README.md) cover the API, database, and React development.
- Development notes cover [Banner parsing](docs/development/phase-1-sync.md), [scheduling](docs/development/phase-2-sync.md), [watchlists](docs/development/phase-3-watchlists.md), and [section activity](docs/development/section-activity.md).
