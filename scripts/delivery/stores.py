"""Resolve the official release, then submit each store under a separate lock."""

import json
import os
import re
import sys
from urllib.parse import urlencode

from oauth_check import curl_exchange
from providers import chrome, chrome_access, chrome_revision, edge, firefox
from release import REPO, DeliveryError, github, latest, numbers, require

from packages import firefox_source, package

STORES = {
    "chrome": (chrome, ("publisherId", "clientId", "clientSecret", "refreshToken")),
    "edge": (edge, ("productId", "clientId", "apiKey")),
    "firefox": (firefox, ("issuer", "secret")),
}


def plan(event, manual, tag, selection, mode):
    if not manual:
        run = event["workflow_run"]
        require(
            run["event"] == "push"
            and run["conclusion"] == "success"
            and run["head_repository"]["full_name"] == REPO
            and run["path"] == ".github/workflows/release.yml",
            "untrusted workflow",
        )
        tag, mode, selection = run["head_branch"], "automatic", "all"
    else:
        require(mode in ("verify", "check", "submit", "retry"), "invalid action")
    numbers(tag)
    require(
        selection in STORES or (selection == "all" and mode != "retry"),
        "select a single store for retry",
    )
    return tag, mode, list(STORES) if selection == "all" else [selection]


def previous(token, release, store):
    query = urlencode(
        {
            "sha": release.sha,
            "environment": "store-receipts",
            "task": "submit-" + store,
            "per_page": 1,
        }
    )
    rows = github("/deployments?" + query, token)
    if not rows:
        return None
    entry = rows[0]
    require(
        entry["task"] == "submit-" + store and entry["sha"] == release.sha, "wrong store receipt"
    )
    states = github(f"/deployments/{int(entry['id'])}/statuses?per_page=1", token)
    return states[0]["state"] if states else "unknown"


def read_credentials(credentials, required):
    require(credentials, "missing store credentials")
    try:
        auth = json.loads(credentials)
    except ValueError:
        raise DeliveryError("invalid store credential JSON") from None
    require(
        isinstance(auth, dict)
        and all(
            isinstance(auth.get(key), str)
            and auth[key].strip()
            and not any(c in auth[key] for c in "\r\n")
            for key in required
        ),
        "incomplete store credentials",
    )
    return auth


def check_credentials(store, auth, version):
    # All diagnostics are fixed strings. Never print values, lengths or hashes.
    for key in STORES[store][1]:
        value = auth[key]
        require(
            value.isascii() and value.isprintable() and not any(c.isspace() for c in value),
            f"check {key} for whitespace or formatting",
        )
        require(
            value[0] not in ("'", '"') and value[-1] not in ("'", '"'),
            f"check {key} for extra quotes",
        )
    if store == "chrome":
        require(auth["clientId"].endswith(".apps.googleusercontent.com"), "check Chrome clientId")
        require(
            not auth["clientSecret"].startswith(("1/", "ya29.", "4/")), "check Chrome clientSecret"
        )
        require(
            not auth["refreshToken"].startswith(("ya29.", "4/", "GOCSPX-", "1%2F")),
            "check Chrome refreshToken",
        )
        _, _, state = chrome_access(auth, exchange=curl_exchange)
        revision = chrome_revision(state, version)
        result = "OAuth exchange and Chrome item access verified"
        if revision == "PUBLISHED":
            return result + ", version published"
        if revision == "PENDING_REVIEW":
            return result + ", version in review"
        return result + ", no matching published or reviewing version"
    if store == "edge":
        require(
            re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", auth["productId"], re.I),
            "check Edge productId GUID",
        )
        require(
            auth["clientId"] != auth["productId"]
            and auth["clientId"] != auth["apiKey"]
            and not re.fullmatch(r"[a-p]{32}", auth["clientId"]),
            "check Edge clientId",
        )
        require(auth["apiKey"] != auth["productId"], "check Edge apiKey")
    return "credential format checked; authorization requires a store operation"


def submit(store, mode, release, token, credentials):
    require(
        store in STORES and mode in ("automatic", "submit", "retry", "verify", "check"),
        "invalid selection",
    )
    if mode == "automatic" and not credentials:
        return "not configured; skipped"
    publish, required = STORES[store]
    if mode == "check":
        return check_credentials(store, read_credentials(credentials, required), release.version)
    archive, digest = package(release, store)
    source = firefox_source(release, archive) if store == "firefox" else None
    if mode == "verify":
        return f"verified package sha256={digest}" + (" and source" if source else "")

    auth = read_credentials(credentials, required)

    # Persist an attempt *before* the first write. If the runner disappears,
    # an operator checks the vendor console before selecting retry for one store.
    state = previous(token, release, store)
    if state == "success":
        return "already submitted"
    require(
        state is None or mode == "retry",
        "previous attempt unresolved; check the store before retrying",
    )
    receipt = github(
        "/deployments",
        token,
        body={
            "ref": release.sha,
            "environment": "store-receipts",
            "task": "submit-" + store,
            "auto_merge": False,
            "required_contexts": [],
            "production_environment": False,
            "description": f"{store} {release.tag} submission",
            "payload": {"tag": release.tag, "sha256": digest},
        },
        codes=(201,),
    )
    require(receipt["sha"] == release.sha, "wrong receipt target")
    path = f"/deployments/{int(receipt['id'])}/statuses"

    def record(outcome):
        github(
            path,
            token,
            body={
                "state": outcome,
                "auto_inactive": False,
                "description": f"{store} {release.tag} submission {outcome}",
            },
            codes=(201,),
        )

    try:
        result = publish(auth, release.version, archive, source)
    except Exception:
        record("error")
        raise
    record("success")
    return result


def main():
    token = os.environ["GH_TOKEN"]
    if sys.argv[1] == "plan":
        with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf8") as f:
            event = json.load(f)
        manual = os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch"
        tag, mode, stores = plan(
            event,
            manual,
            os.environ["INPUT_TAG"],
            os.environ["INPUT_STORE"],
            os.environ["INPUT_MODE"],
        )
        release = latest(
            token,
            expected_tag=tag,
            expected_sha="" if manual else event["workflow_run"]["head_sha"],
        )
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as f:
            print(f"tag={tag}\nsha={release.sha}\nmode={mode}\nstores={json.dumps(stores)}", file=f)
        print(f"{tag} at {release.sha} — {mode}")
    else:
        release = latest(
            token, expected_tag=os.environ["RELEASE_TAG"], expected_sha=os.environ["RELEASE_SHA"]
        )
        store = os.environ["STORE"]
        outcome = submit(store, os.environ["MODE"], release, token, os.getenv("STORE_AUTH", ""))
        message = f"{release.tag} {store} — {outcome}"
        print(message)
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf8") as summary:
            print(message, file=summary)


if __name__ == "__main__":
    try:
        main()
    except DeliveryError as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Store delivery stopped: unexpected configuration, archive or API response")
