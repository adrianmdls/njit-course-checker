"""Verify disposable Compose ownership on a local Docker engine."""

import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from docker_fixture import DockerFixture, PROJECT_LABEL, RUN_LABEL, docker_environment


class DockerFixtureTests(unittest.TestCase):
    def test_host_environment_cannot_override_the_fixture(self):
        with patch.dict(os.environ, COMPOSE_FILE="unrelated.yaml", COMPOSE_PROFILES="other",
                        COMPOSE_PROJECT_NAME="unrelated", APP_ENV="production",
                        DB_PASSWORD="host-password", SMTP_HOST="external.invalid"):
            env = docker_environment(DB_PASSWORD="fixture-only")
        self.assertEqual(env["DB_PASSWORD"], "fixture-only")
        self.assertTrue({"COMPOSE_FILE", "COMPOSE_PROFILES", "COMPOSE_PROJECT_NAME",
                         "APP_ENV", "SMTP_HOST"}.isdisjoint(env))

    def fixture(self, *, unhealthy=False):
        scratch = tempfile.TemporaryDirectory(prefix="njit-isolation-test-")
        self.addCleanup(scratch.cleanup)
        path = Path(scratch.name)
        fixture = path / "compose.json"
        db = {"image": "mariadb:lts", "entrypoint": ["sleep", "infinity"],
              "volumes": ["db:/var/lib/mysql"]}
        if unhealthy:
            db["healthcheck"] = {"test": ["CMD", "false"], "interval": "100ms", "retries": 1}
        fixture.write_text(json.dumps({"services": {"db": db, "artifact": {"build": "."}},
                                       "volumes": {"db": {}}}), encoding="utf-8")
        (path / "Dockerfile").write_text("FROM scratch\nCOPY artifact /artifact\n", encoding="utf-8")
        (path / "artifact").write_text("first\n", encoding="utf-8")
        stack = DockerFixture("njit-isolation-test", [fixture], docker_environment())
        return stack, path

    def resources(self, stack):
        owner = ("--filter", f"label={RUN_LABEL}={stack.run_id}")
        return tuple(
            sorted(stack.docker(kind, "ls", "-q", *options, *owner).splitlines())
            for kind, options in (("container", ("--all",)), ("network", ()),
                                  ("volume", ()), ("image", ("--all",)))
        )

    def test_setup_failure_cleans_only_its_resources_and_leaves_other_run_intact(self):
        survivor, path = self.fixture()
        survivor.prepare(path)
        self.addCleanup(survivor.cleanup)
        survivor.command("build", "artifact")
        survivor.command("up", "-d", "--wait", "--wait-timeout", "15", "db")
        before = self.resources(survivor)
        self.assertTrue(all(len(items) == 1 for items in before), before)

        failed, path = self.fixture(unhealthy=True)
        previous = f"{failed.project}-artifact-previous"
        failed.prepare(path, extra_images=(previous,))
        snapshots = []

        class FailedSetup(unittest.TestCase):
            @classmethod
            def setUpClass(cls):
                cls.addClassCleanup(failed.cleanup)
                failed.command("build", "artifact")
                failed.docker("image", "tag", f"{failed.project}-artifact", previous)
                (path / "artifact").write_text("second\n", encoding="utf-8")
                failed.command("build", "artifact")
                started = failed.command("up", "-d", "--wait", "--wait-timeout", "15", "db", check=False)
                snapshots.append(self.resources(failed))
                if started.returncode:
                    raise RuntimeError(started.stderr)

            def test_never_reached(self):
                self.fail("The unhealthy service unexpectedly started")

        result = unittest.TestResult()
        unittest.defaultTestLoader.loadTestsFromTestCase(FailedSetup).run(result)
        self.assertEqual(len(result.errors), 1, (result.errors, result.failures))
        self.assertIn("unhealthy", result.errors[0][1])
        self.assertEqual([len(items) for items in snapshots[0]], [1, 1, 1, 2], snapshots)
        self.assertEqual(self.resources(failed), ([], [], [], []))
        self.assertEqual(self.resources(survivor), before)

        survivor.cleanup()
        self.assertEqual(self.resources(survivor), ([], [], [], []))

    def test_preexisting_volume_at_the_fixture_name_is_never_adopted(self):
        stack, path = self.fixture()
        owner, _ = self.fixture()
        volume = f"{stack.project}_db"
        owner.docker("volume", "create", "--label", f"{RUN_LABEL}={owner.run_id}",
                     "--label", f"{PROJECT_LABEL}={owner.project}", volume)
        self.addCleanup(owner.cleanup)
        with self.assertRaisesRegex(AssertionError, "volume is shared or already exists"):
            stack.prepare(path)
        self.assertEqual(self.resources(stack), ([], [], [], []))
        [details] = json.loads(owner.docker("volume", "inspect", volume))
        self.assertEqual(details["Labels"][RUN_LABEL], owner.run_id)

    def test_cleanup_checks_inspected_ownership_before_removal(self):
        stack, _ = self.fixture()
        for run_id, project in (("unrelated", stack.project), (stack.run_id, "unrelated")):
            with self.subTest(run_id=run_id, project=project):
                inspected = [{"Labels": {RUN_LABEL: run_id, PROJECT_LABEL: project}}]
                with patch.object(stack, "docker", return_value=json.dumps(inspected)) as docker:
                    with self.assertRaisesRegex(AssertionError, "label did not match"):
                        stack._remove("volume", "unrelated-db")
                    docker.assert_called_once_with("volume", "inspect", "unrelated-db")


if __name__ == "__main__":
    unittest.main(verbosity=2)
