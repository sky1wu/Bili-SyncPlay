"""GitHub-hosted client for the restricted single-node deployment endpoint."""

import base64
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from release import DeliveryError, latest, require

RESULTS = {
    "probe-ok": "host, health and authenticated metrics verified",
    "verified-current": "target version active, health and authenticated metrics verified",
    "current": "no upgrade required",
    "busy": "deferred by live connection policy",
    "outside-window": "deferred by the host clock",
    "waiting-history": "deferred until recent traffic history is complete",
    "staged": "candidate built without switching the service",
    "deployed": "service switched and checked",
}


def send(operation, target, env):
    require(operation in ("probe", "stage", "deploy"), "invalid operation")
    host = env["BSP_SSH_HOST"].strip()
    port = int(env.get("BSP_SSH_PORT") or 22)
    require(
        re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]*", host) and 0 < port <= 65535,
        "invalid SSH endpoint",
    )
    algorithm, public = env["BSP_SSH_HOST_KEY"].strip().split()
    require(
        algorithm == "ssh-ed25519" and base64.b64decode(public, validate=True),
        "invalid pinned host key",
    )
    with tempfile.TemporaryDirectory() as work:
        known, identity = Path(work, "known_hosts"), Path(work, "key")
        known.write_text(f"bsp-target {algorithm} {public}\n", encoding="ascii")
        identity.touch(mode=0o600)
        identity.write_text(env["BSP_SSH_PRIVATE_KEY"].strip() + "\n", encoding="ascii")
        result = subprocess.run(
            [
                "ssh",
                "-T",
                "-F",
                "/dev/null",
                "-p",
                str(port),
                "-i",
                str(identity),
                "-o",
                "BatchMode=yes",
                "-o",
                "IdentitiesOnly=yes",
                "-o",
                "IdentityAgent=none",
                "-o",
                "ForwardAgent=no",
                "-o",
                "ClearAllForwardings=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "HostKeyAlias=bsp-target",
                "-o",
                "GlobalKnownHostsFile=/dev/null",
                "-o",
                f"UserKnownHostsFile={known}",
                "-o",
                "ConnectTimeout=20",
                "-o",
                "ServerAliveInterval=20",
                "bsp-trigger@" + host,
                "bsp-delivery",
            ],
            input=f"{operation} {target.tag} {target.sha}\n",
            env={"PATH": "/usr/bin:/bin"},
            text=True,
            timeout=2250,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    status = result.stdout.strip()
    require(
        result.returncode == 0 and status in RESULTS,
        "SSH or host operation failed; inspect the protected host journal",
    )
    return status


if __name__ == "__main__":
    try:
        release = latest(os.environ["GH_TOKEN"])
        operation = os.environ["OPERATION"]
        result = send(operation, release, os.environ)
        message = f"{release.tag} — {RESULTS[result]}"
        print(message)
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf8") as summary:
            print(message, file=summary)
    except DeliveryError as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Deployment configuration or transport error")
