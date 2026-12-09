"""Run the production checker connection with an isolated local Compose stack."""

import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from docker_fixture import DockerFixture, docker_environment


ROOT = Path(__file__).resolve().parents[2]


class ProductionComposeTests(unittest.TestCase):
    def test_verified_checker_connection_survives_backend_restarts(self):
        scratch = tempfile.TemporaryDirectory(prefix="njit-production-test-")
        self.addCleanup(scratch.cleanup)
        path = Path(scratch.name).resolve()

        def openssl(*args):
            subprocess.run(["openssl", *args], cwd=path, check=True, capture_output=True, timeout=30)

        openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                "-subj", "/CN=Fixture CA", "-keyout", "ca.key", "-out", "ca.pem")
        openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=checker-api",
                "-keyout", "server.key", "-out", "server.csr")
        (path / "extensions.cnf").write_text("subjectAltName=DNS:checker-api\nextendedKeyUsage=serverAuth\n")
        openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
                "-CAcreateserial", "-days", "1", "-extfile", "extensions.cnf", "-out", "server.pem")
        # The private scratch directory restricts host access to the fixture key.
        (path / "server.key").chmod(0o644)
        overlay = path / "fixture.yaml"
        overlay.write_text("""services:
  db:
    ports: !reset []
    volumes:
      - type: tmpfs
        target: /var/lib/mysql
    healthcheck:
      interval: 1s
  backend:
    healthcheck:
      interval: 1s
  frontend:
    ports: !reset []
  checker:
    command: [sleep, infinity]
    volumes:
      - type: tmpfs
        target: /app/data
""")
        env = docker_environment(
            APP_ORIGIN="https://fixture.invalid", APP_ENV="development",
            CHECKER_API_URL="http://wrong.invalid", CHECKER_TERMS='["202710"]',
            CHECKER_API_TOKEN="fixture-checker-token", SESSION_SECRET="fixture-only-session-secret-0123456789",
            DB_ROOT_PASSWORD="fixture-root-password", DB_PASSWORD="fixture-app-password",
            CHECKER_TLS_CA_FILE=str(path / "ca.pem"), CHECKER_TLS_CERT_FILE=str(path / "server.pem"),
            CHECKER_TLS_KEY_FILE=str(path / "server.key"),
        )
        stack = DockerFixture("njit-production-test", [ROOT / "compose.yaml", ROOT / "compose.production.yaml", overlay], env)
        stack.prepare(path)
        self.addCleanup(stack.cleanup)
        config = json.loads(stack.command("config", "--format", "json").stdout)
        services = config["services"]
        self.assertTrue(config["networks"]["checker-api"]["internal"])
        self.assertEqual({name for name, service in services.items() if "checker-api" in service.get("networks", {})},
                         {"backend", "checker"})
        self.assertFalse(services["backend"].get("ports"))
        self.assertEqual(set(services["checker"]["networks"]), {"checker-api", "checker-egress"})
        self.assertEqual(services["checker"]["environment"]["CHECKER_API_URL"], "https://checker-api:3002")
        self.assertNotIn("REQUESTS_CA_BUNDLE", services["checker"]["environment"])
        self.assertNotIn("SSL_CERT_FILE", services["checker"]["environment"])
        stack.command("up", "-d", "--build", "--wait", "--wait-timeout", "90")

        def targets():
            call = stack.command("exec", "-T", "checker", "python", "-c",
                                 "from src.checker_api import get_monitoring_targets; print(get_monitoring_targets())")
            self.assertEqual(call.stdout.strip(), "[]")

        targets()
        stack.command("exec", "-T", "checker", "python", "-c", """
import os
import requests
from src.checker_api import get_monitoring_targets, submit_department_snapshot

assert submit_department_snapshot('CS', '202710', [])['sections'] == 0
for url, trust in [('https://backend:3002', os.environ['CHECKER_API_CA_FILE']),
                   ('https://checker-api:3002', requests.certs.where())]:
    os.environ.update(CHECKER_API_URL=url, CHECKER_API_CA_FILE=trust)
    try:
        get_monitoring_targets()
    except requests.RequestException:
        pass
    else:
        raise AssertionError('Invalid certificate accepted')
""")
        stack.command("exec", "-T", "backend", "node", "-e", """
const assert = require('node:assert/strict');
const { createConnection } = require('node:net');
const { networkInterfaces } = require('node:os');
const interfaces = networkInterfaces();
const other = Object.entries(interfaces).filter(([name]) => name !== 'checker0')
  .flatMap(([, addresses]) => addresses).filter(entry => entry.family === 'IPv4');
assert.ok(other.some(entry => !entry.internal));
for (const { address } of other) {
  const socket = createConnection(3002, address);
  socket.setTimeout(2000, () => { throw new Error('Timed out'); });
  socket.once('connect', () => { throw new Error('Private listener reached on ' + address); });
  socket.once('error', error => assert.equal(error.code, 'ECONNREFUSED'));
}
""")
        browser = stack.command("exec", "-T", "frontend", "wget", "-O", "-",
                                "http://127.0.0.1/api/internal/sync/targets", check=False)
        self.assertIn("404 Not Found", browser.stderr)
        stack.command("restart", "backend")
        stack.command("up", "-d", "--no-deps", "--wait", "--wait-timeout", "45", "backend")
        targets()
        original = stack.command("ps", "-q", "backend").stdout.strip()
        stack.command("up", "-d", "--no-deps", "--force-recreate", "--wait", "--wait-timeout", "45", "backend")
        self.assertNotEqual(stack.command("ps", "-q", "backend").stdout.strip(), original)
        targets()


if __name__ == "__main__":
    unittest.main(verbosity=2)
