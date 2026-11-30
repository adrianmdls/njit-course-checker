"""Run the email frontend with a disposable MariaDB, worker, Mailpit and Chrome."""

import json
import os
import socket
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path

from test_pipeline import COMPOSE, ROOT, run_browser


class EmailVerificationBrowserTests(unittest.TestCase):
    def test_disposable_verification_and_course_notification(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        project = f"njit-verify-test-{uuid.uuid4().hex[:10]}"
        base = ["docker", "compose", "--env-file", os.devnull, "-p", project,
                "-f", str(ROOT / "compose.yaml"), "-f", str(COMPOSE.with_name("email-browser-compose.yaml")),
                "--profile", "email"]
        settings = dict(INTEGRATION_HTTP_PORT=str(port), APP_ORIGIN=f"http://localhost:{port}",
                        APP_ENV="development", SESSION_SECRET="disposable-browser-session-secret",
                        DB_ROOT_PASSWORD="fixture-root-password", DB_PASSWORD="integration-only-password",
                        CHECKER_API_TOKEN="integration-only-checker-token", CHECKER_TERMS='["202710"]',
                        EMAIL_ENABLED="true", EMAIL_TOKEN_ENCRYPTION_KEY="b" * 64,
                        EMAIL_WORKER_DB_PASSWORD="c" * 64, EMAIL_FROM="course-checker@example.invalid",
                        SMTP_HOST="mailpit", SMTP_PORT="1025",
                        SMTP_TLS_MODE="none", SMTP_USER="", SMTP_PASSWORD="", API_SCHEME="http")
        env = {**os.environ, **settings}

        def command(*args):
            result = subprocess.run(base + list(args), env=env, capture_output=True, text=True, timeout=600)
            self.assertEqual(result.returncode, 0, f"Disposable Compose {args[0]} failed\n{result.stdout}\n{result.stderr}")
            return result.stdout.strip()

        self.addCleanup(command, "down")
        config = json.loads(command("config", "--format", "json"))
        mounts = config["services"]["db"]["volumes"]
        self.assertEqual([m["type"] for m in mounts if m["target"] == "/var/lib/mysql"], ["tmpfs"])
        self.assertFalse(config["services"]["db"].get("ports"))
        with tempfile.TemporaryDirectory(prefix="njit-previous-frontend-") as old:
            archive = subprocess.check_output(["git", "archive", "HEAD", "frontend"], cwd=ROOT)
            subprocess.run(["tar", "-xf", "-", "-C", old], input=archive, check=True)
            # Keep the previous asset distinct even after Commit 7 becomes HEAD.
            with (Path(old) / "frontend/src/main.jsx").open("a", encoding="utf-8") as main:
                main.write("\ndocument.documentElement.dataset.fixturePreviousBuild = 'true'\n")
            build = subprocess.run(["docker", "build", "-t", f"{project}-frontend", f"{old}/frontend"],
                                   capture_output=True, text=True, timeout=600)
            self.assertEqual(build.returncode, 0, build.stderr)
        command("build", "backend", "email-worker")
        command("up", "-d", "--no-build", "--wait", "--wait-timeout", "120", "frontend", "backend", "db", "mailpit", "email-worker")
        identity = {
            "project": project,
            "origin": settings["APP_ORIGIN"],
            "backend": command("ps", "-q", "backend"),
            "inbox": "http://" + command("port", "mailpit", "8025"),
            "compose": base[1:],
            "settings": settings,
        }
        browser = run_browser(["node", str(COMPOSE.with_name("email_verification_browser.mjs"))], identity, timeout=240)
        self.assertEqual(browser.returncode, 0, browser.stdout)
        print(browser.stdout, flush=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
