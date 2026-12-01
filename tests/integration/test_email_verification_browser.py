"""Run the email frontend with a disposable MariaDB, worker, Mailpit and Chrome."""

import json
import os
import socket
import subprocess
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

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

        def http(url, data=None):
            request = Request(url)
            if data is not None:
                request = Request(url, data=json.dumps(data).encode(), headers={
                    "Content-Type": "application/json", "Origin": settings["APP_ORIGIN"],
                    "X-Requested-With": "NJIT-Course-Checker",
                })
            try:
                response = urlopen(request, timeout=5)
            except HTTPError as error:
                response = error
            with response:
                return response.status, json.load(response)

        def ready(expected):
            deadline = time.monotonic() + 40
            while time.monotonic() < deadline:
                result = http(settings["APP_ORIGIN"] + "/api/ready")
                if result == expected:
                    return
                time.sleep(0.25)
            self.assertEqual(result, expected)

        def sql(statement, params):
            code = """const pool = require('./src/db');
              pool.execute(process.argv[1], JSON.parse(process.argv[2]))
                .then(([result]) => console.log(JSON.stringify(result))).finally(() => pool.end());"""
            return json.loads(command("exec", "-T", "backend", "node", "-e", code, statement, json.dumps(params)))

        healthy = (200, {"status": "ready", "database": "ready", "email": "ready"})
        delayed = (503, {"status": "unavailable", "database": "ready", "email": "unavailable"})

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
        command("up", "-d", "--no-build", "--wait", "--wait-timeout", "120", "frontend", "backend", "db", "mailpit")
        ready(delayed)
        self.assertEqual(http(settings["APP_ORIGIN"] + "/api/health"),
                         (200, {"status": "ok", "database": "connected"}))
        command("up", "-d", "--no-build", "--wait", "--wait-timeout", "90", "email-worker")
        ready(healthy)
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

        command("stop", "email-worker")
        ready(delayed)
        command("up", "-d", "--no-build", "--wait", "--wait-timeout", "90", "email-worker")
        ready(healthy)
        command("stop", "mailpit")
        ready(delayed)
        email = "readiness@example.invalid"
        status, registration = http(settings["APP_ORIGIN"] + "/api/auth/register", {
            "username": "readiness_fixture", "email": email, "password": "disposable-readiness-password",
        })
        self.assertEqual(status, 201)
        self.assertTrue(registration["verification_email_queued"])
        self.assertTrue(registration["email_delivery_delayed"])
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            [job] = sql("""SELECT status, attempt_count, last_error_code FROM EmailOutbox
              WHERE email_type='verification' AND user_id=(SELECT id FROM Users WHERE email=?)""", [email])
            if job["last_error_code"] == "EMAIL_UNAVAILABLE":
                break
            time.sleep(0.5)
        self.assertEqual(job, {"status": "pending", "attempt_count": 1, "last_error_code": "EMAIL_UNAVAILABLE"})
        sql("""INSERT INTO EmailOutbox (user_id, email_type, dedupe_key, payload, available_at, expires_at)
          SELECT id, 'course_availability', UNHEX(SHA2('readiness-failed-fixture', 256)), '{}',
            UTC_TIMESTAMP(6), UTC_TIMESTAMP(6) + INTERVAL 1 HOUR FROM Users WHERE email=?""", [email])

        health = """fetch('http://127.0.0.1:3001/health')
          .then(async r => console.log(JSON.stringify([r.status, await r.json()])))"""
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            status, worker = json.loads(command("exec", "-T", "email-worker", "node", "-e", health))
            if worker["queue"]["pending"] >= 1 and worker["queue"]["failed"] >= 1:
                break
            time.sleep(0.5)
        self.assertEqual(status, 503)
        self.assertEqual(worker["status"], "smtp_unavailable")
        self.assertEqual(set(worker), {"status", "queue"})
        self.assertGreaterEqual(worker["queue"]["pending"], 1)
        self.assertGreaterEqual(worker["queue"]["failed"], 1)

        command("up", "-d", "--no-build", "mailpit")
        ready(healthy)
        # The worker retained its normal five-minute retry schedule during the outage.
        # Make just the disposable fixture job due so the test can observe delivery.
        retry = """UPDATE EmailOutbox SET available_at=UTC_TIMESTAMP(6)
            WHERE email_type='verification' AND status='pending' AND attempt_count=1
              AND user_id=(SELECT id FROM Users WHERE email=?)"""
        self.assertEqual(sql(retry, [email])["affectedRows"], 1)
        deadline = time.monotonic() + 30
        inbox = "http://" + command("port", "mailpit", "8025")
        messages = []
        while time.monotonic() < deadline:
            try:
                _, payload = http(inbox + "/api/v1/messages")
            except URLError:
                time.sleep(0.25)
                continue
            messages = [mail for mail in payload.get("messages", []) if any(to["Address"] == email for to in mail["To"])]
            if messages:
                break
            time.sleep(0.25)
        self.assertEqual(len(messages), 1)
        print("PASS missing and stopped workers, SMTP outage, queued-email feedback, queue counts, and recovered Mailpit delivery", flush=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
