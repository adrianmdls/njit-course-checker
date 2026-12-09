"""Run and clean up one disposable Compose project."""

import json
import os
from pathlib import Path
import subprocess
import uuid


RUN_LABEL = "io.njit.course-checker.integration-run"
PROJECT_LABEL = "com.docker.compose.project"
DOCKER_ENV = {
    "PATH", "HOME", "TMPDIR", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR",
    "SSH_AUTH_SOCK", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST",
    "DOCKER_API_VERSION", "DOCKER_CERT_PATH", "DOCKER_TLS", "DOCKER_TLS_VERIFY",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "SSL_CERT_FILE", "SSL_CERT_DIR",
}


def docker_environment(**settings):
    return {**{key: value for key, value in os.environ.items() if key in DOCKER_ENV}, **settings}


class DockerFixture:
    def __init__(self, project_prefix, files, environment, profiles=()):
        self.project = f"{project_prefix}-{uuid.uuid4().hex}"
        self.run_id = uuid.uuid4().hex
        self.environment = environment
        self.compose = ["docker", "compose", "--env-file", os.devnull, "-p", self.project]
        for profile in profiles:
            self.compose.extend(("--profile", profile))
        for path in files:
            self.compose.extend(("-f", str(path)))
        self.image_tags = set()

    def command(self, *args, settings=None, override=None, input=None, timeout=600, check=True):
        options = ["-f", str(override)] if override else []
        return self._run(self.compose + options, *args, settings=settings, input=input, timeout=timeout, check=check)

    def docker(self, *args, timeout=30):
        return self._run(["docker"], *args, timeout=timeout).stdout

    def _run(self, prefix, *args, settings=None, input=None, timeout=600, check=True):
        result = subprocess.run([*prefix, *args], input=input, env={**self.environment, **(settings or {})},
                                capture_output=True, text=True, timeout=timeout)
        if check and result.returncode:
            raise AssertionError(f"Docker command failed: {args[0]}\n{result.stdout}\n{result.stderr}")
        return result

    def prepare(self, directory, extra_images=()):
        # Include profiled services in the ownership labels, even if they start later.
        config = json.loads(self._run(self.compose + ["--profile", "*"], "config", "--format", "json",
                                      timeout=30).stdout)
        if self.docker("container", "ls", "-aq", "--filter", f"label={PROJECT_LABEL}={self.project}").strip():
            raise AssertionError(f"Containers already exist for {self.project}")
        labels = {RUN_LABEL: self.run_id}
        overlay = {"services": {}}
        images = set(extra_images)
        for name, service in config["services"].items():
            if "container_name" in service:
                raise AssertionError(f"Fixture service {name} has a fixed container name")
            spec = {"labels": labels}
            if "build" in service:
                image = service.get("image", f"{self.project}-{name}")
                images.add(image)
                spec.update(image=image, build={"labels": labels})
            overlay["services"][name] = spec
        for image in sorted(images):
            if not image.startswith(f"{self.project}-") or "/" in image or ":" in image:
                raise AssertionError(f"Fixture build has an unscoped image: {image}")
            tag = f"{image}:latest"
            if self.docker("image", "ls", "-q", "--filter", f"reference={tag}").strip():
                raise AssertionError(f"Fixture image already exists: {tag}")
            self.image_tags.add(tag)
        for section in ("networks", "volumes"):
            specs = config.get(section, {})
            if not specs:
                continue
            kind = section[:-1]
            existing = set(self.docker(kind, "ls", "--format", "{{.Name}}",
                                       "--filter", f"name={self.project}_").splitlines())
            for spec in specs.values():
                name = spec["name"]
                if spec.get("external") or not name.startswith(f"{self.project}_") or name in existing:
                    raise AssertionError(f"Fixture {kind} is shared or already exists: {name}")
            overlay[section] = {name: {"labels": labels} for name in specs}
        path = Path(directory).resolve() / "ownership.json"
        path.write_text(json.dumps(overlay), encoding="utf-8")
        self.compose.extend(("-f", str(path)))

    def cleanup(self):
        errors = []
        owner = f"label={RUN_LABEL}={self.run_id}"
        for kind in ("container", "network", "volume", "image"):
            try:
                options = ["--quiet", "--filter", owner]
                if kind in ("container", "image"):
                    options.append("--all")
                if kind != "volume":
                    options.append("--no-trunc")
                resources = self.docker(kind, "ls", *options).splitlines()
            except (AssertionError, subprocess.TimeoutExpired) as error:
                errors.append(f"{kind}: {error}")
                continue
            for resource in dict.fromkeys(resources):
                try:
                    self._remove(kind, resource)
                except (AssertionError, subprocess.TimeoutExpired) as error:
                    errors.append(f"{kind} {resource}: {error}")
        if errors:
            raise AssertionError(f"Cleanup failed for {self.project}\n" + "\n".join(errors))

    def _remove(self, kind, resource):
        [details] = json.loads(self.docker(kind, "inspect", resource))
        labels = details.get("Config", details).get("Labels") or {}
        if labels.get(RUN_LABEL) != self.run_id:
            raise AssertionError("Resource ownership label did not match")
        if kind != "image" and labels.get(PROJECT_LABEL) != self.project:
            raise AssertionError("Compose project label did not match")
        if kind == "image":
            tags = set(details.get("RepoTags") or ())
            for tag in sorted(tags & self.image_tags):
                self.docker("image", "rm", "--no-prune", tag)
            # A failed build or a moved tag can leave an untagged fixture image.
            if not tags and not details.get("RepoDigests"):
                self.docker("image", "rm", "--no-prune", details["Id"])
        elif kind == "container":
            self.docker("container", "rm", "--force", details["Id"])
        else:
            self.docker(kind, "rm", details.get("Id", details["Name"]))
