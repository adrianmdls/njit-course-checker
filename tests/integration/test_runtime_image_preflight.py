"""Exercise the AWS runtime scripts with local fixtures and stubbed AWS and Terraform."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


TERRAFORM = Path(__file__).resolve().parents[2] / "infrastructure" / "terraform"
ACCOUNT = "010603499490"
REGISTRY = f"{ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com"
DB_ARN = f"arn:aws:rds:us-east-1:{ACCOUNT}:db:fixture-db"

MOCK_TOOL = """
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
env = os.environ
name = Path(sys.argv[0]).name
with open(env["FIXTURE_LOG"], "a") as log:
    log.write(json.dumps([name, *args]) + "\\n")
if name == "terraform":
    action = args[1]
    if action == "workspace": print("default")
    elif action == "output": print("fixture-db")
    elif action == "plan":
        Path(next(value[5:] for value in args if value.startswith("-out="))).touch()
    elif action == "show": print(Path(env["FIXTURE_PLAN"]).read_text())
    else: sys.exit(f"Unexpected Terraform operation: {action}")
else:
    command = args[args.index("--no-cli-pager") + 1:]
    if command[:2] == ["sts", "get-caller-identity"]:
        print(env["FIXTURE_ACCOUNT"])
    elif command[:2] == ["rds", "describe-db-instances"]:
        print("stopped")
    elif command[:2] == ["ecr", "describe-images"]:
        repo = command[command.index("--repository-name") + 1]
        tag = command[command.index("--image-ids") + 1].removeprefix("imageTag=")
        if tag == env.get("FIXTURE_MISSING"):
            sys.exit("ImageNotFoundException")
        print(json.dumps({"imageDetails": [{
            "registryId": env["FIXTURE_ACCOUNT"], "repositoryName": repo,
            "imageTags": [tag], "imageDigest": "sha256:" + "f" * 64,
            "imageStatus": "ARCHIVED" if tag == env.get("FIXTURE_ARCHIVED") else "ACTIVE",
        }]}))
    else: sys.exit(f"Unexpected AWS operation: {command[:2]}")
"""


def saved_plan(runtime, *, use_foreign_registry=False, missing_image=False):
    resources = [{"mode": "managed", "address": "aws_db_instance.database", "values": {"arn": DB_ARN}}]
    suites = {
        "frontend": ("course-frontend", "frontend-release"),
        "backend": ("course-backend", "backend-release"),
        "email_worker": ("course-backend", "backend-release"),
        "checker": ("course-backend", "checker-release"),
    }
    images = {}
    if runtime:
        for name, (repository, tag) in suites.items():
            resources.append({"mode": "managed", "type": "aws_ecs_service", "name": name,
                              "address": f"aws_ecs_service.{name}[0]"})
            resources.append({"mode": "managed", "type": "aws_ecs_task_definition",
                              "address": f"aws_ecs_task_definition.{name}[0]", "values": {}})
            # CloudFront values are unknown on restoration, including JSON that references them.
            if name != "checker" or not missing_image:
                registry = "000000000000.dkr.ecr.us-east-1.amazonaws.com" if use_foreign_registry else REGISTRY
                images[name] = f"{registry}/{repository}:{tag}"
        resources.append({"mode": "managed", "type": "aws_ecs_task_definition",
                          "address": "aws_ecs_task_definition.db_initializer[0]", "values": {
                              "container_definitions": json.dumps([{"image": f"{REGISTRY}/course-backend:init-release"}]),
                          }})
    return {
        "complete": True,
        "configuration": {"root_module": {"resources": [
            {"address": f"aws_ecs_service.{name}", "count_expression": {"references": ["var.enable_runtime"]}}
            for name in suites
        ]}},
        "planned_values": {"root_module": {"resources": resources},
                           "outputs": {"runtime_images": {"value": images}}},
        "variables": {"enable_runtime": {"value": runtime}, "enable_email": {"value": runtime}},
        "prior_state": {"values": {"root_module": {"resources": [
            {"address": "data.aws_caller_identity.current", "values": {"account_id": ACCOUNT}},
        ]}}},
    }


class RuntimeImagePreflightTests(unittest.TestCase):
    def run_script(self, plan, script="start", **settings):
        with tempfile.TemporaryDirectory(prefix="njit-runtime-test-") as scratch:
            path = Path(scratch).resolve()
            for name in ("start.sh", "stop.sh", "runtime-common.sh", "runtime.tfvars", "idle.tfvars"):
                shutil.copyfile(TERRAFORM / name, path / name)
            (path / ".terraform").mkdir()
            for name in ("aws", "terraform"):
                mock = path / name
                mock.write_text(f"#!{sys.executable}\n{MOCK_TOOL}")
                mock.chmod(0o700)
            (path / "plan.json").write_text(json.dumps(plan))
            log = path / "calls.jsonl"
            log.touch()
            env = dict(PATH=f"{path}:{os.environ['PATH']}", TMPDIR=str(path),
                       FIXTURE_LOG=str(log), FIXTURE_PLAN=str(path / "plan.json"), FIXTURE_ACCOUNT=ACCOUNT, **settings)
            result = subprocess.run(["bash", str(path / f"{script}.sh")], env=env,
                                    input="no\n", text=True, capture_output=True, timeout=20)
            self.assertFalse((path / ".terraform/runtime-operation.lock").exists(), result.stderr)
            self.assertEqual(list(path.glob("njit-runtime.*")), [], result.stderr)
            calls = [json.loads(line) for line in log.read_text().splitlines()]
        return result, calls

    def test_checks_every_service_image_before_confirmation_when_task_json_is_unknown(self):
        result, calls = self.run_script(saved_plan(True))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Cancelled.", result.stdout)
        ecr_calls = [call for call in calls if "describe-images" in call]
        self.assertEqual([call[call.index("--image-ids") + 1] for call in ecr_calls],
                         ["imageTag=backend-release", "imageTag=checker-release", "imageTag=frontend-release"])
        self.assertTrue(all(call[call.index("--registry-id") + 1] == ACCOUNT for call in ecr_calls))
        self.assertTrue(all(calls.index(call) < next(i for i, args in enumerate(calls)
                                                    if "describe-db-instances" in args) for call in ecr_calls))
        self.assertNotIn("apply", [argument for call in calls for argument in call])

    def test_missing_or_archived_image_prevents_startup(self):
        for setting in ("FIXTURE_MISSING", "FIXTURE_ARCHIVED"):
            with self.subTest(setting=setting):
                result, calls = self.run_script(saved_plan(True), **{setting: "frontend-release"})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("course-frontend:frontend-release", result.stderr)
                self.assertNotIn("Type yes", result.stdout)
                self.assertFalse(any("rds" in call or "apply" in call for call in calls))

    def test_foreign_or_missing_service_images_fail_without_querying_ecr(self):
        for plan in (saved_plan(True, use_foreign_registry=True), saved_plan(True, missing_image=True)):
            result, calls = self.run_script(plan)
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertIn("planned", result.stderr)
            self.assertFalse(any("ecr" in call or "rds" in call for call in calls))

    def test_stop_has_no_ecr_dependency(self):
        result, calls = self.run_script(saved_plan(False), script="stop")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Cancelled.", result.stdout)
        self.assertFalse(any("ecr" in call for call in calls))


if __name__ == "__main__":
    unittest.main(verbosity=2)
