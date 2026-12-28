"""Release identity and bounded HTTP for the delivery workflows and the systemd host."""

import json
import re
from contextlib import closing
from dataclasses import dataclass
from http.client import HTTPSConnection
from urllib.parse import urlsplit

REPO = "sky1wu/Bili-SyncPlay"
API = "https://api.github.com/repos/" + REPO
TAG = re.compile(r"v(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}")
SHA = re.compile("[a-f0-9]{40}")


# Distinct from empty or null JSON in a completed response.
PENDING = object()


class DeliveryError(Exception):
    """Only static labels and status codes are safe for a public Actions log."""


def require(ok, message):
    if not ok:
        raise DeliveryError(message)


def numbers(tag):
    require(isinstance(tag, str) and TAG.fullmatch(tag), "invalid stable tag")
    parts = tuple(int(n) for n in tag[1:].split("."))
    require(0 < max(parts) <= 65535, "invalid version")
    return parts


def error_codes(body):
    """Yield identifiers in order of specificity. Never use messages or metadata."""
    if not isinstance(body, dict):
        return
    error = body.get("error", body)
    if not isinstance(error, dict):
        yield error
        return
    details = error.get("details")
    if isinstance(details, list):
        for detail in details:
            if not isinstance(detail, dict):
                continue
            for field, key in (("violations", "type"), ("fieldViolations", "reason")):
                entries = detail.get(field)
                if isinstance(entries, list):
                    for entry in entries:
                        if isinstance(entry, dict):
                            yield entry.get(key)
        for detail in details:
            if isinstance(detail, dict):
                yield detail.get("reason")
    yield error.get("code")
    yield error.get("status")


def failure_hint(response, hints):
    """Return only compile-time labels. Reason phrases may also echo user input."""
    if not hints or response.status not in (400, 401, 403, 404):
        return ""
    hint = hints.get(str(response.reason).strip().casefold())
    if not hint:
        try:
            for key in error_codes(json.loads(response.read(65536))):
                if isinstance(key, str):
                    hint = hints.get(key.strip().casefold())
                    if hint:
                        break
        except Exception:
            # A non-JSON, oversized or unreadable body still has an HTTP status.
            pass
    return f" ({hint})" if hint else ""


def request(
    method,
    url,
    *,
    headers=None,
    data=None,
    codes=(200,),
    label="API",
    timeout=30,
    headers_only=False,
    error_hints=None,
):
    """Never forward credentials on redirects or retry a possibly accepted write."""
    headers = {"User-Agent": "Bili-SyncPlay-release", **(headers or {})}
    if isinstance(data, dict):
        headers["Content-Type"] = "application/json"
        data = json.dumps(data).encode()
    target = urlsplit(url)
    require(
        target.scheme == "https" and target.hostname and not target.username, "invalid API endpoint"
    )
    path = target.path + ("?" + target.query if target.query else "")
    try:
        # One explicit HTTPS exchange. Preserve the spelling of vendor headers
        # (notably X-ClientID) and never follow a redirect with credentials.
        with closing(HTTPSConnection(target.hostname, target.port, timeout=timeout)) as connection:
            connection.request(method, path, body=data, headers=headers)
            with connection.getresponse() as response:
                if response.status not in codes:
                    hint = failure_hint(response, error_hints)
                    raise DeliveryError(f"{label} HTTP {response.status}{hint}")
                # Only a caller explicitly accepting 202 on a status GET
                # can receive this sentinel. Its body may be empty or text.
                if method == "GET" and response.status == 202:
                    return PENDING, response.headers
                if headers_only or response.status == 404:
                    return None, response.headers
                body = response.read(2_000_001)
                require(len(body) <= 2_000_000, f"{label} response too large")
                return json.loads(body) if body.strip() else {}, response.headers
    except DeliveryError:
        raise
    except Exception:
        raise DeliveryError(f"{label} transport or response error") from None


def github(path, token="", *, body=None, codes=(200,)):
    headers = {"Accept": "application/vnd.github+json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    return request(
        "GET" if body is None else "POST",
        API + path,
        headers=headers,
        data=body,
        codes=codes,
        label="GitHub",
    )[0]


@dataclass(frozen=True)
class Release:
    tag: str
    sha: str
    assets: list

    @property
    def version(self):
        return self.tag[1:]


def latest(token="", *, expected_tag="", expected_sha=""):
    """A mutable release title or target_commitish is not a commit identity."""
    data = github("/releases/latest", token)
    tag = data["tag_name"]
    numbers(tag)
    require(
        not data["draft"] and not data["prerelease"] and data["published_at"],
        "release is not stable",
    )
    require(not expected_tag or tag == expected_tag, "not the latest release")
    obj = github("/git/ref/tags/" + tag, token)["object"]
    if obj["type"] == "tag":
        require(SHA.fullmatch(obj["sha"]), "invalid annotated tag")
        obj = github("/git/tags/" + obj["sha"], token)["object"]
    sha = obj["sha"]
    require(obj["type"] == "commit" and SHA.fullmatch(sha), "invalid tag commit")
    require(not expected_sha or sha == expected_sha, "release commit changed")
    # GitHub includes the file diffs on page one only. Ancestry needs just the
    # merge base, which is present even on an empty second page.
    comparison = github(f"/compare/{sha}...main?per_page=1&page=2", token)
    require(comparison["merge_base_commit"]["sha"] == sha, "tag is outside main")
    return Release(tag, sha, data["assets"])
