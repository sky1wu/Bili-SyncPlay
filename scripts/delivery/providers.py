"""Vendor submission protocols. No blind retries of upload or publish calls."""

import base64
import hashlib
import hmac
import json
import re
import time
import uuid
from urllib.parse import quote, urlencode, urlsplit

from release import PENDING, DeliveryError, request, require

from packages import CHROME_ID, FIREFOX_ID

EDGE_ERRORS = {
    "client id is invalid": "client ID rejected",
    "invalidclientid": "client ID rejected",
    "invalidapikey": "API key rejected",
    "api key is invalid": "API key rejected",
    "invalidproductid": "product ID rejected",
    "productnotfound": "product unavailable",
    "accessdenied": "access denied",
}


def poll(read, tries=60, interval=5):
    for attempt in range(tries):
        result = read()
        if result is not None:
            return result
        if attempt + 1 < tries:
            time.sleep(interval)
    raise DeliveryError("operation still pending; check the store before retrying")


CHROME_API = "https://chromewebstore.googleapis.com"
CHROME_ERRORS = {
    "no_two_factor_auth": "publisher requires two-step verification",
    "publisher_condition_not_met": "publisher action required",
    "invalid_package": "invalid package",
    "not_updateable": "item cannot be updated",
    "invalid_privacy_policy_url": "check privacy policy URL",
    "invalid_homepage_url": "check homepage URL",
    "failed_precondition": "store precondition not met",
    "invalid_argument": "check store listing and request fields",
    "permission_denied": "publisher permission denied",
    "not_found": "item or publisher not found",
}


def chrome_status(item, headers):
    state = request(
        "GET",
        CHROME_API + item + ":fetchStatus",
        headers=headers,
        label="Chrome status",
        error_hints=CHROME_ERRORS,
    )[0]
    require(state["itemId"] == CHROME_ID and not state.get("takenDown"), "Chrome item unavailable")
    return state


def exchange_token(url, fields, errors):
    return request(
        "POST",
        url,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        data=urlencode(fields).encode(),
        label="Chrome OAuth",
        error_hints=errors,
    )[0]["access_token"]


def chrome_access(auth, exchange=exchange_token):
    publisher = auth["publisherId"]
    require(re.fullmatch(r"[a-zA-Z0-9_-]+", publisher), "invalid Chrome publisher ID")
    token = exchange(
        "https://oauth2.googleapis.com/token",
        {
            "client_secret": auth["clientSecret"],
            "grant_type": "refresh_token",
            "refresh_token": auth["refreshToken"],
            "client_id": auth["clientId"],
        },
        {
            "invalid_grant": "refresh grant rejected",
            "invalid_client": "OAuth client rejected",
            "unauthorized_client": "OAuth client not authorized",
            "invalid_scope": "OAuth scope rejected",
            "invalid_request": "invalid OAuth request",
        },
    )
    headers = {"Authorization": "Bearer " + token}
    item = f"/v2/publishers/{publisher}/items/{CHROME_ID}"
    return headers, item, chrome_status(item, headers)


def chrome_revision(state, version):
    """Only a matching package version is evidence for this release."""
    for key in ("publishedItemRevisionStatus", "submittedItemRevisionStatus"):
        revision = state.get(key) or {}
        if revision.get("state") in ("PUBLISHED", "PENDING_REVIEW") and any(
            row.get("crxVersion") == version for row in revision.get("distributionChannels", [])
        ):
            return revision["state"]
    return None


def chrome(auth, version, archive, source=None):
    headers, item, state = chrome_access(auth)
    if chrome_revision(state, version):
        return "already submitted"
    submitted = state.get("submittedItemRevisionStatus") or {}
    require(
        submitted.get("state") not in ("PENDING_REVIEW", "STAGED"),
        "another Chrome submission is pending",
    )
    require(state.get("lastAsyncUploadState") != "IN_PROGRESS", "another Chrome upload is pending")
    result = request(
        "POST",
        CHROME_API + "/upload" + item + ":upload",
        headers={**headers, "Content-Type": "application/zip"},
        data=archive,
        label="Chrome upload",
        error_hints=CHROME_ERRORS,
    )[0]
    require(result["itemId"] == CHROME_ID, "unexpected Chrome upload target")
    upload = result.get("uploadState")
    if upload == "IN_PROGRESS":

        def progress():
            current = chrome_status(item, headers).get("lastAsyncUploadState")
            return None if current == "IN_PROGRESS" else current or "UNKNOWN"

        upload = poll(progress)
    else:
        require(result.get("crxVersion") == version, "Chrome upload version mismatch")
    require(upload == "SUCCEEDED", "Chrome upload failed")
    published = request(
        "POST",
        CHROME_API + item + ":publish",
        headers=headers,
        data={"publishType": "DEFAULT_PUBLISH"},
        label="Chrome submit",
        error_hints=CHROME_ERRORS,
    )[0]
    require(
        published.get("itemId") == CHROME_ID
        and published.get("state") in ("PENDING_REVIEW", "PUBLISHED"),
        "unexpected Chrome submission state",
    )
    return "submitted"


def edge(auth, version, archive, source=None):
    product = auth["productId"]
    require(re.fullmatch(r"[a-zA-Z0-9_-]+", product), "invalid Edge product ID")
    root = f"https://api.addons.microsoftedge.microsoft.com/v1/products/{product}/submissions"
    headers = {"Authorization": "ApiKey " + auth["apiKey"], "X-ClientID": auth["clientId"]}

    def operation(path, data, content_type, label):
        _, response = request(
            "POST",
            root + path,
            data=data,
            headers={**headers, "Content-Type": content_type},
            codes=(202,),
            label=label,
            headers_only=True,
            error_hints=EDGE_ERRORS,
        )
        operation_id = urlsplit(response.get("Location", "")).path.rstrip("/").split("/")[-1]
        require(re.fullmatch(r"[a-zA-Z0-9_-]+", operation_id), "missing Edge operation ID")

        def progress():
            # A Location value identifies an operation, never a destination for credentials.
            result = request(
                "GET",
                root + path + "/operations/" + operation_id,
                headers=headers,
                codes=(200, 202),
                label=label + " status",
                error_hints=EDGE_ERRORS,
            )[0]
            if result is PENDING:
                return None
            require(
                isinstance(result, dict) and result.get("id") == operation_id,
                "unexpected Edge operation",
            )
            if result.get("status") == "InProgress":
                return None
            require(result.get("status") == "Succeeded", label + " failed")
            return True

        poll(progress)

    operation("/draft/package", archive, "application/zip", "Edge upload")
    operation("", f"Bili-SyncPlay {version}".encode(), "text/plain", "Edge submit")
    return "submitted"


def amo_token(auth):
    def encode(data):
        return base64.urlsafe_b64encode(data).rstrip(b"=")

    now = int(time.time())
    claims = {"iss": auth["issuer"], "jti": uuid.uuid4().hex, "iat": now, "exp": now + 120}
    content = encode(b'{"alg":"HS256","typ":"JWT"}') + b"." + encode(json.dumps(claims).encode())
    signature = hmac.digest(auth["secret"].encode(), content, hashlib.sha256)
    return "JWT " + (content + b"." + encode(signature)).decode()


def firefox(auth, version, archive, source):
    require(source, "Firefox source archive missing")
    base = "https://addons.mozilla.org/api/v5/addons"
    addon = "/addon/" + quote(FIREFOX_ID, safe="") + "/"
    versions = addon + "versions/"

    def call(method, path, label, *, fields=(), codes=(200,)):
        headers = {"Authorization": amo_token(auth)}
        data = None
        if fields:
            boundary = uuid.uuid4().hex
            body = bytearray()
            for name, value, filename in fields:
                body.extend(
                    f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"'.encode()
                )
                if filename:
                    body.extend(
                        f'; filename="{filename}"\r\nContent-Type: application/zip'.encode()
                    )
                body.extend(b"\r\n\r\n" + value + b"\r\n")
            body.extend(f"--{boundary}--\r\n".encode())
            headers["Content-Type"] = "multipart/form-data; boundary=" + boundary
            data = bytes(body)
        return request(method, base + path, label=label, headers=headers, data=data, codes=codes)[0]

    record = call("GET", addon, "Firefox listing")
    require(record.get("guid") == FIREFOX_ID, "unexpected Firefox listing")
    prev = call("GET", versions + version + "/", "Firefox version", codes=(200, 404))
    if prev is not None:
        require(
            prev.get("channel") == "listed"
            and prev.get("version") == version
            and not prev.get("is_disabled")
            and (prev.get("file") or {}).get("status") in ("public", "unreviewed"),
            "conflicting Firefox version",
        )
        return "already submitted"
    upload = call(
        "POST",
        "/upload/",
        "Firefox upload",
        codes=(200, 201, 202),
        fields=[("channel", b"listed", None), ("upload", archive, "extension.zip")],
    )
    key = upload["uuid"]
    require(re.fullmatch("[A-Za-z0-9_-]+", key), "invalid Firefox upload identifier")

    def progress():
        state = call(
            "GET",
            "/upload/" + key + "/?" + urlencode({"full_check": "true", "addon": str(record["id"])}),
            "Firefox validation",
        )
        if state.get("processed") is False:
            return None
        require(
            state.get("processed") is True
            and state.get("valid") is True
            and state.get("channel") == "listed"
            and state.get("version") == version
            and state.get("uuid") == key,
            "Firefox validation failed",
        )
        return state

    poll(progress)
    created = call(
        "POST",
        versions,
        "Firefox submit",
        codes=(200, 201, 202),
        fields=[("upload", key.encode(), None), ("source", source, "source.zip")],
    )
    require(
        created.get("version") == version and created.get("channel") == "listed",
        "unexpected Firefox submission state",
    )
    return "submitted"
