"""Run the backend suite serially against Docker MariaDB on an internal network."""

import json
from pathlib import Path
import sys
import tempfile

from docker_fixture import DockerFixture, docker_environment


ROOT = Path(__file__).resolve().parents[2]
PASSWORD = "test-only-password"


def main():
    with tempfile.TemporaryDirectory(prefix="njit-backend-suite-") as scratch:
        path = Path(scratch) / "compose.json"
        path.write_text(json.dumps({
            "services": {
                "db": {
                    "image": "mariadb:lts",
                    "environment": {"MARIADB_ROOT_PASSWORD": PASSWORD, "MARIADB_ROOT_HOST": "%",
                                    "MARIADB_DATABASE": "njit_course_checker"},
                    "tmpfs": ["/var/lib/mysql"],
                    "healthcheck": {"test": ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"],
                                    "interval": "1s", "timeout": "5s", "retries": 60},
                },
                "suite": {
                    "profiles": ["tools"],
                    "build": str(ROOT / "backend"),
                    # Several backend tests connect explicitly over loopback.
                    "network_mode": "service:db",
                    "environment": {"TEST_DB_HOST": "127.0.0.1", "TEST_DB_PORT": "3306", "TEST_DB_PASSWORD": PASSWORD},
                    "volumes": [
                        f"{ROOT / 'backend/test'}:/app/test:ro",
                        f"{ROOT / 'database'}:/database:ro",
                        f"{ROOT / 'infrastructure/db-initializer'}:/infrastructure/db-initializer:ro",
                    ],
                },
            },
            "networks": {"default": {"internal": True}},
        }), encoding="utf-8")
        fixture = DockerFixture("njit-backend-suite", [path], docker_environment())
        fixture.prepare(scratch)
        try:
            fixture.command("build", "suite")
            fixture.command("up", "-d", "--wait", "--wait-timeout", "90", "db")
            files = sys.argv[1:] or [f"test/{test.name}" for test in sorted((ROOT / "backend/test").glob("*.test.cjs"))]
            result = fixture.command("run", "--rm", "--no-deps", "-T", "suite",
                                     "node", "--test", "--test-concurrency=1", *files, check=False)
            print(result.stdout, end="")
            print(result.stderr, end="", file=sys.stderr)
            return result.returncode
        finally:
            fixture.cleanup()


if __name__ == "__main__":
    sys.exit(main())
