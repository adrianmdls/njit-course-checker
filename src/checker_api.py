"""Submit normalized Banner snapshots to the Express backend."""

import os
import json
import re
from contextlib import nullcontext
from urllib.parse import urlsplit

import requests


class CheckerOperationalError(Exception):
    """Configuration or access failure requiring operator attention."""


class CheckerConfigurationError(CheckerOperationalError, ValueError):
    pass


class CheckerAccessError(CheckerOperationalError, requests.HTTPError):
    pass


def checker_api_configuration():
    url = os.getenv("CHECKER_API_URL", "")
    token = os.getenv("CHECKER_API_TOKEN", "")
    try:
        # urlsplit can silently strip controls, so check the original value first.
        if not url or not url.isascii() or any(ord(char) <= 32 or ord(char) == 127 for char in url):
            raise ValueError
        parts = urlsplit(url)
        if (parts.scheme not in ("http", "https") or "?" in url or "#" in url or "\\" in url
                or not re.fullmatch(r"(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::[0-9]+)?", parts.netloc)
                or parts.port == 0 or not re.fullmatch(r"[/A-Za-z0-9._~!$&'()*+,;=:@%\-]*", parts.path)
                or re.search(r"%(?![0-9A-Fa-f]{2})", parts.path)):
            raise ValueError
        host = parts.hostname.removesuffix(".")
        if len(host) > 253 or (":" not in host and any(
            not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in host.split(".")
        )):
            raise ValueError
    except ValueError:
        raise CheckerConfigurationError(
            "Set CHECKER_API_URL to an HTTP(S) backend base URL with a valid host and port, "
            "without credentials, a query, or a fragment."
        ) from None
    if not re.fullmatch(r"[A-Za-z0-9._~+/\-]+=*", token):
        raise CheckerConfigurationError(
            "Set CHECKER_API_TOKEN to the backend's bearer token, with no whitespace or quotes."
        )
    ca_file = os.getenv("CHECKER_API_CA_FILE")
    if ca_file is not None and (parts.scheme != "https" or not os.path.isfile(ca_file) or not os.access(ca_file, os.R_OK)):
        raise CheckerConfigurationError("CHECKER_API_CA_FILE requires a readable CA bundle and an HTTPS CHECKER_API_URL.")
    return url.rstrip("/"), token


# Exact field/reason combinations emitted by Express. Untrusted response text is
# never included in exceptions, logs, or tracebacks.
_VALIDATION_REASONS = {
    "body": {"invalid_body"}, "subject": {"invalid_subject"}, "term": {"invalid_term"},
    "sections": {"invalid_sections"}, "row": {"invalid_row"},
    "course": {"invalid_course", "subject_mismatch"},
    "title": {"invalid_title", "conflicting_title"}, "crn": {"invalid_crn", "conflicting_crn"},
    "section": {"invalid_section"}, "status": {"invalid_status"},
    "max_enrollment": {"invalid_enrollment"}, "current_enrollment": {"invalid_enrollment"},
}


def _validation_diagnostic(response):
    try:
        body = response.json()
    except ValueError:
        return None
    diagnostic = body.get("validation") if isinstance(body, dict) else None
    if not isinstance(diagnostic, dict):
        return None
    field, reason, index = (diagnostic.get(key) for key in ("field", "reason", "row_index"))
    if (not isinstance(field, str) or not isinstance(reason, str)
            or reason not in _VALIDATION_REASONS.get(field, set())
            or (index is not None and (type(index) is not int or not 0 <= index < 10000))):
        return None
    return {"field": field, "row_index": index, "reason": reason}


def _request(method, path, payload=None):
    """Call an internal endpoint without exposing credentials in errors."""
    api_url, token = checker_api_configuration()
    ca_file = os.getenv("CHECKER_API_CA_FILE")

    try:
        with requests.Session() if ca_file else nullcontext() as session:
            if session:
                session.trust_env = False
                session.verify = ca_file
            request = session.request if session else requests.request
            response = request(
                method, f"{api_url}{path}",
                json=payload,
                headers={"Authorization": f"Bearer {token}"},
                timeout=(5, 30),
                allow_redirects=False,
            )
        response.raise_for_status()
    except requests.HTTPError as error:
        status = error.response.status_code
        if status in (401, 403):
            raise CheckerAccessError(
                f"Department synchronization authentication or authorization failed (HTTP {status}). "
                "Check CHECKER_API_TOKEN and backend access policy."
            ) from None
        if status in (400, 503):
            try:
                body = error.response.json()
            except ValueError:
                body = None
            code = body.get("code") if isinstance(body, dict) else None
            if status == 503 and code == "CHECKER_AUTH_UNCONFIGURED":
                raise CheckerAccessError(
                    "Backend checker authentication is not configured (HTTP 503). Set matching CHECKER_API_TOKEN values."
                ) from None
            if status == 400 and code == "CHECKER_HTTPS_REQUIRED":
                raise CheckerAccessError(
                    "Backend checker access requires HTTPS (HTTP 400). Check CHECKER_API_URL and proxy TLS settings."
                ) from None
        message = "Department synchronization failed"
        diagnostic = _validation_diagnostic(error.response) if status == 400 else None
        detail = " " + json.dumps(diagnostic) if diagnostic else ""
        safe_error = requests.HTTPError(f"{message} (HTTP {status}).{detail}")
        safe_error.validation = diagnostic
        raise safe_error from None
    except OSError:
        # Do not log request headers, response bodies, or exceptions containing URLs.
        raise requests.RequestException(
            "Could not reach the department synchronization backend; check CHECKER_API_URL and connectivity."
        ) from None

    if not 200 <= response.status_code < 300:
        raise requests.RequestException(
            f"Department synchronization returned HTTP {response.status_code}; redirects are not followed."
        )
    try:
        return response.json()
    except ValueError:
        raise requests.RequestException("Department synchronization backend returned invalid JSON.") from None


def submit_department_snapshot(subject, term, sections):
    """Send one snapshot; callers must not hold a department database lock."""
    return _request("POST", "/api/internal/sync/department", {
        "subject": subject, "term": term, "sections": sections,
    })


def get_monitoring_targets():
    """Retrieve distinct watched subject/term pairs."""
    result = _request("GET", "/api/internal/sync/targets")
    try:
        targets = result["targets"]
        if not isinstance(targets, list) or any(
            not isinstance(target, dict)
            or not isinstance(target.get("subject"), str)
            or not isinstance(target.get("term"), str)
            for target in targets
        ):
            raise ValueError
    except (KeyError, TypeError, ValueError):
        raise requests.RequestException("Monitoring backend returned invalid targets.") from None
    return targets
