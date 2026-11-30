"""Exercise the real local Compose MariaDB service on disposable named volumes."""

import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
import uuid


ROOT = Path(__file__).resolve().parents[2]
WORKER_PASSWORD = "a" * 64
OTHER_PASSWORD = "b" * 64
ROOT_PASSWORD = "fixture-only-root-password"
WORKER_SCRIPT = "/docker-entrypoint-initdb.d/02-email-worker.sh"
MIGRATION = ROOT / "database/migrations/06-email-outbox.sql"
ACCOUNT_COUNT = "SELECT COUNT(*) FROM mysql.user WHERE User = 'njit_email_worker';"


class LocalEmailInitializationTests(unittest.TestCase):
    def stack(self, legacy=False):
        project = f"njit-init-test-{uuid.uuid4().hex[:12]}"
        scratch = tempfile.TemporaryDirectory(prefix="njit-init-test-")
        self.addCleanup(scratch.cleanup)
        overlay = Path(scratch.name) / "compose.fixture.yaml"
        fixture = f"""services:
  db:
    container_name: {project}-db
    ports: !reset []
    healthcheck:
      interval: 1s
      retries: 5
"""
        if legacy:
            fixture += """    volumes:
      - ./backend/test/fixtures/pre-email-schema.sql:/docker-entrypoint-initdb.d/01-schema.sql:ro
"""
        overlay.write_text(fixture)
        base = ["docker", "compose", "--env-file", os.devnull, "-p", project,
                "-f", str(ROOT / "compose.yaml"), "-f", str(overlay)]
        env = dict(os.environ, DB_ROOT_PASSWORD=ROOT_PASSWORD, DB_PASSWORD="fixture-only-app-password",
                   SESSION_SECRET="fixture-only-session-secret-at-least-32-bytes",
                   CHECKER_TERMS='["202710"]', EMAIL_ENABLED="false", EMAIL_WORKER_DB_PASSWORD="")

        def command(*args, settings=None, input=None, check=True):
            result = subprocess.run(base + list(args), cwd=ROOT, env={**env, **(settings or {})},
                                    input=input, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    text=True, timeout=90)
            if check and result.returncode:
                self.fail(f"Disposable Compose {args[0]} failed\n{result.stdout}\n{result.stderr}")
            return result

        self.addCleanup(command, "down", "--volumes", "--remove-orphans")
        return command

    def start_db(self, command, settings=None):
        command("up", "-d", "--wait", "--wait-timeout", "40", "db", settings=settings)

    def sql(self, command, statement, *, worker=False, check=True):
        password_var, user = ("EMAIL_WORKER_DB_PASSWORD", "njit_email_worker") if worker else ("MARIADB_ROOT_PASSWORD", "root")
        return command("exec", "-T", "db", "bash", "-c",
                       'MYSQL_PWD="${!1}" exec mariadb --protocol=socket --user="$2" --batch --skip-column-names njit_course_checker',
                       "--", password_var, user, input=statement, check=check)

    def test_fresh_enabled_provisions_and_checks_the_restricted_account(self):
        command = self.stack()
        settings = {"EMAIL_ENABLED": "true", "EMAIL_WORKER_DB_PASSWORD": WORKER_PASSWORD}
        self.start_db(command, settings)
        self.assertEqual(self.sql(command, ACCOUNT_COUNT).stdout.strip(), "1")
        self.assertEqual(self.sql(command, "SELECT CURRENT_USER();", worker=True).stdout.strip(), "njit_email_worker@%")
        self.sql(command, "SELECT id, status FROM EmailOutbox LIMIT 0;", worker=True)
        for statement in ("SELECT password_hash FROM Users LIMIT 0;", "SELECT data FROM sessions LIMIT 0;",
                          "UPDATE Sections SET status = 'OPEN' WHERE 1 = 0;", "DELETE FROM Watchlists WHERE 1 = 0;"):
            with self.subTest(statement=statement):
                result = self.sql(command, statement, worker=True, check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("denied", result.stderr.lower())

        self.sql(command, "REVOKE SELECT (title) ON njit_course_checker.Courses FROM 'njit_email_worker'@'%';")
        mismatch = command("exec", "-T", "-e", f"EMAIL_WORKER_DB_PASSWORD={OTHER_PASSWORD}",
                           "db", "bash", WORKER_SCRIPT, check=False)
        self.assertNotEqual(mismatch.returncode, 0)
        self.assertIn("does not authenticate as the existing njit_email_worker account", mismatch.stderr)
        self.assertTrue(all(secret not in mismatch.stdout + mismatch.stderr
                            for secret in (WORKER_PASSWORD, OTHER_PASSWORD, ROOT_PASSWORD)))
        self.assertNotEqual(self.sql(command, "SELECT title FROM Courses LIMIT 0;", worker=True, check=False).returncode, 0)
        for _ in range(2):
            command("exec", "-T", "db", "bash", WORKER_SCRIPT)
        self.sql(command, "SELECT title FROM Courses LIMIT 0;", worker=True)

    def test_fresh_disabled_uses_no_worker_credentials(self):
        command = self.stack()
        self.start_db(command)
        self.assertEqual(self.sql(command, ACCOUNT_COUNT).stdout.strip(), "0")
        self.sql(command, "SELECT id FROM EmailOutbox LIMIT 0;")

    def test_enabled_requires_a_valid_password_before_bootstrapping(self):
        command = self.stack()
        for password in ("", "malformed-fixture-password"):
            result = command("run", "--rm", "--no-deps", "-T", "db", check=False,
                             settings={"EMAIL_ENABLED": "true", "EMAIL_WORKER_DB_PASSWORD": password})
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Set EMAIL_WORKER_DB_PASSWORD to 64 hexadecimal characters.", result.stderr)
            self.assertNotIn("malformed-fixture-password", result.stdout + result.stderr)
        # A corrected retry on the same volume still goes through first-time init.
        self.start_db(command, {"EMAIL_ENABLED": "true", "EMAIL_WORKER_DB_PASSWORD": WORKER_PASSWORD})
        self.assertEqual(self.sql(command, ACCOUNT_COUNT).stdout.strip(), "1")

    def test_existing_volume_requires_manual_migration_and_provisioning(self):
        command = self.stack(legacy=True)
        self.start_db(command)
        self.sql(command, "INSERT INTO Users (username, email, password_hash) VALUES ('fixture', 'fixture@example.invalid', 'fixture');")
        self.start_db(command, {"EMAIL_ENABLED": "true", "EMAIL_WORKER_DB_PASSWORD": WORKER_PASSWORD})
        self.assertEqual(self.sql(command, ACCOUNT_COUNT).stdout.strip(), "0")
        before_migration = command("exec", "-T", "db", "bash", WORKER_SCRIPT, check=False)
        self.assertNotEqual(before_migration.returncode, 0)
        self.assertIn("Apply migration 06 before provisioning", before_migration.stderr)
        self.assertEqual(self.sql(command, ACCOUNT_COUNT).stdout.strip(), "0")

        self.sql(command, MIGRATION.read_text())
        command("exec", "-T", "db", "bash", WORKER_SCRIPT)
        self.sql(command, "SELECT user_id FROM EmailVerificationTokens LIMIT 0;", worker=True)
        self.assertEqual(self.sql(command, "SELECT username FROM Users;").stdout.strip(), "fixture")

    def test_failed_init_hook_keeps_a_restarted_database_unhealthy_until_repaired(self):
        command = self.stack(legacy=True)
        settings = {"EMAIL_ENABLED": "true", "EMAIL_WORKER_DB_PASSWORD": WORKER_PASSWORD}
        failed = command("run", "--rm", "--no-deps", "-T", "db", settings=settings, check=False)
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("Apply migration 06 before provisioning", failed.stderr)

        command("up", "-d", "db", settings=settings)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self.sql(command, "SELECT 1;", check=False).returncode == 0:
                break
            time.sleep(0.5)
        else:
            self.fail("The disposable database did not start for manual repair")
        unhealthy = command("exec", "-T", "db", "bash", "-c",
                            "test -e /var/lib/mysql/.email-worker-init-incomplete", check=False)
        self.assertEqual(unhealthy.returncode, 0)
        self.assertNotEqual(command("up", "-d", "--wait", "--wait-timeout", "12", "db",
                                    settings=settings, check=False).returncode, 0)
        self.sql(command, MIGRATION.read_text())
        command("exec", "-T", "db", "bash", WORKER_SCRIPT)
        self.start_db(command, settings)
        self.sql(command, "SELECT id FROM EmailOutbox LIMIT 0;", worker=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
