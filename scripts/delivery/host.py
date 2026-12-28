#!/usr/bin/python3 -I
"""Root-owned forced-command endpoint. It never accepts shell commands or files."""

import fcntl
import json
import os
import pwd
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

# Installed beside two root-owned modules. -I ignores PYTHONPATH and user site.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from release import (
    REPO,
    SHA,
    DeliveryError,
    Release,
    latest,
    numbers,
    require,
)
from rollout import Policy, read_metrics, rollout
from traffic import record

CONFIG = Path("/etc/bsp-delivery.json")
ROOT = Path("/opt/bsp-releases")
BUILD_USER = "bsp-build"
OPERATIONS = ("probe", "stage", "deploy")
RESULTS = {
    "probe-ok",
    "verified-current",
    "staged",
    "deployed",
    "busy",
    "outside-window",
    "waiting-history",
    "current",
}


def parse(line):
    parts = line.split()
    require(len(parts) == 3, "invalid request")
    operation, tag, sha = parts
    require(operation in OPERATIONS and SHA.fullmatch(sha), "invalid request")
    numbers(tag)
    return operation, Release(tag, sha, [])


def run(*args, timeout=20, cwd=None, program=None):
    return subprocess.run(
        args,
        stdin=subprocess.DEVNULL if program is None else None,
        input=program,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=timeout,
        text=True,
        cwd=cwd,
    ).stdout.strip()


def replace(path, data, mode=0o644):
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".deploy-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(fd)
            os.fchmod(fd, mode)
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


class Host:
    def __init__(self, config):
        self.unit = config["unit"]
        require(
            re.fullmatch(r"bili-syncplay-[A-Za-z0-9_-]+\.service", self.unit), "invalid service"
        )
        self.port = config["port"]
        self.metrics = config.get("metrics_port", self.port)
        for port in (self.port, self.metrics):
            require(type(port) is int and 0 < port < 65536, "invalid port")
        self.dropin = Path("/etc/systemd/system", self.unit + ".d", "90-bsp-release.conf")
        self.block = ROOT / "switch-pending.json"
        self.minimum = numbers(config["minimum_tag"])
        self.traffic = ROOT / (self.unit + ".traffic.json")

    def verify_release(self, target):
        require(numbers(target.tag) >= self.minimum, "release below floor")
        latest(expected_tag=target.tag, expected_sha=target.sha)

    def pid(self):
        run("systemctl", "is-active", "--quiet", self.unit)
        pid = int(run("systemctl", "show", self.unit, "-p", "MainPID", "--value"))
        require(pid > 1 and Path("/proc", str(pid)).stat().st_uid != 0, "unknown service process")
        return pid

    def live(self):
        pid = self.pid()
        proc = Path("/proc", str(pid))
        uid = proc.stat().st_uid
        require(uid != 0, "privileged service")
        # Never load application code with deployment privileges. The probe
        # uses the running server's config layer, user and working directory.
        # Only the two metrics come back through the pipe.
        samples = run(
            "runuser",
            "-u",
            pwd.getpwuid(uid).pw_name,
            "--",
            "env",
            "-i",
            "PATH=/usr/bin:/bin",
            "/usr/bin/node",
            "--input-type=module",
            "-",
            str(proc),
            str(self.port),
            str(self.metrics),
            program=Path(__file__).with_name("live.mjs").read_text(encoding="utf8"),
            cwd="/",
        )
        require(pid == self.pid(), "unstable service")
        return read_metrics(samples, pid)

    def history(self):
        if not self.traffic.exists():
            return []
        require(
            not self.traffic.is_symlink() and self.traffic.stat().st_size <= 16384,
            "invalid local history",
        )
        return json.loads(self.traffic.read_text(encoding="utf8"))

    def sample(self):
        live = self.live()
        rows = record(self.history(), time.time(), live.connections)
        replace(self.traffic, json.dumps(rows).encode(), 0o600)

    def ensure_unblocked(self):
        require(not self.block.exists(), "previous switch requires inspection")

    def stage(self, target):
        dest = ROOT / f"{target.tag}-{target.sha}"
        marker = dest / ".verified"
        files = (
            "server/dist/index.js",
            "packages/protocol/dist/index.js",
            "packages/admin-ui/dist/index.html",
        )
        if dest.exists():
            require(
                not dest.is_symlink()
                and marker.read_text().strip() == target.sha
                and all((dest / f).is_file() for f in files),
                "invalid existing release",
            )
            return dest

        build = pwd.getpwnam(BUILD_USER)
        # No GitHub/SSH credential or server environment is passed to a build.
        temp = Path(tempfile.mkdtemp(dir=ROOT, prefix=".building-"))
        app = temp / "app"

        def build_cmd(*args, cwd=app, timeout=180):
            try:
                return run(
                    "runuser",
                    "-u",
                    BUILD_USER,
                    "--",
                    "env",
                    "-i",
                    "PATH=/usr/bin:/bin",
                    f"HOME={temp}",
                    "CI=true",
                    "GIT_TERMINAL_PROMPT=0",
                    *args,
                    cwd=cwd,
                    timeout=timeout,
                )
            except subprocess.SubprocessError:
                raise DeliveryError(f"build step failed: {args[0]} {args[1]}") from None

        try:
            os.chown(temp, build.pw_uid, build.pw_gid)
            build_cmd(
                "git",
                "clone",
                "--quiet",
                "--depth=1",
                "--single-branch",
                "--branch",
                target.tag,
                f"https://github.com/{REPO}.git",
                "app",
                cwd=temp,
            )
            require(build_cmd("git", "rev-parse", "HEAD") == target.sha, "tag changed")
            for file in ("package.json", "server/package.json", "packages/protocol/package.json"):
                require(
                    json.loads((app / file).read_text())["version"] == target.version,
                    "version mismatch",
                )
            install = (
                "npm",
                "ci",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--engine-strict",
            )
            build_cmd(*install, timeout=300)
            for package in ("protocol", "server", "admin-ui"):
                build_cmd("npm", "run", "build", "-w", "@bili-syncplay/" + package)
            build_cmd(*install, "--omit=dev", timeout=240)
            build_cmd(
                "node",
                "--input-type=module",
                "-e",
                'await import("./server/dist/app.js"); await import("@bili-syncplay/protocol")',
            )
            require(app.is_dir() and not app.is_symlink(), "invalid build path")
            for name in files:
                require(
                    (app / name).is_file() and not (app / name).is_symlink(), "incomplete build"
                )
            # Freeze the tree before making it selectable. Never follow symlinks.
            run("chown", "-hR", "root:root", app, timeout=60)
            run("chmod", "-R", "u=rwX,go=rX", app, timeout=60)
            replace(app / marker.name, target.sha.encode())
            os.rename(app, dest)
            return dest
        finally:
            shutil.rmtree(temp)

    def begin(self, target):
        self.ensure_unblocked()
        self.dropin.parent.mkdir(exist_ok=True)
        require(not self.dropin.is_symlink(), "invalid systemd drop-in")
        previous = self.dropin.read_bytes() if self.dropin.exists() else None
        if previous is not None:
            require(previous.startswith(b"# Managed by bsp-delivery\n"), "unmanaged override")
        backup = {"target": target.tag, "previous": previous.decode() if previous else None}
        replace(self.block, json.dumps(backup).encode(), 0o600)
        return previous

    def activate(self, path):
        data = (
            "# Managed by bsp-delivery\n[Service]\nExecStart=\n"
            f"ExecStart=/usr/bin/node {path}/server/dist/index.js\nTimeoutStopSec=160s\n"
        )
        replace(self.dropin, data.encode())

    def restore(self, previous):
        if previous is None:
            self.dropin.unlink(missing_ok=True)
        else:
            replace(self.dropin, previous)

    def restart(self):
        run("systemctl", "daemon-reload", timeout=30)
        run("systemctl", "restart", self.unit, timeout=210)

    def wait_healthy(self, version, old_pid):
        end = time.monotonic() + 65
        verified = None
        while time.monotonic() < end:
            try:
                live = self.live()
                if live.version == version and live.pid != old_pid:
                    if verified == live.pid:
                        return
                    verified = live.pid
                else:
                    verified = None
            except Exception:
                verified = None
            time.sleep(3)
        raise DeliveryError("service failed post-checks")

    def finish(self):
        self.block.unlink()


def execute(operation, target):
    config = json.loads(CONFIG.read_text())
    host = Host(config)
    policy = Policy(**config["policy"])
    with (ROOT / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return rollout(operation, target, policy, host)


def dispatch():
    # An SSH disconnect must not kill a switch or rollback midway through.
    line = sys.stdin.buffer.readline(160)
    require(line.endswith(b"\n"), "invalid request")
    operation, target = parse(line.decode("ascii"))
    receipt = Path("/run", "bsp-delivery-" + uuid.uuid4().hex)
    try:
        run(
            "systemd-run",
            "--collect",
            "--quiet",
            "--wait",
            "--unit=bsp-delivery",
            "--property=UMask=0022",
            str(Path(__file__).resolve()),
            "--worker",
            receipt.name,
            operation,
            target.tag,
            target.sha,
            timeout=2200,
        )
        result = receipt.read_text().strip()
        require(result in RESULTS, "deployment failed")
        print(result)
    finally:
        receipt.unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        if len(sys.argv) == 1:
            dispatch()
        elif sys.argv[1:] == ["--sample"]:
            config = json.loads(CONFIG.read_text(encoding="utf8"))
            if Policy(**config["policy"]).low_percentile is not None:
                Host(config).sample()
        else:
            require(
                len(sys.argv) == 6
                and sys.argv[1] == "--worker"
                and re.fullmatch(r"bsp-delivery-[0-9a-f]{32}", sys.argv[2]),
                "invalid job",
            )
            result = execute(*parse(" ".join(sys.argv[3:])))
            replace(Path("/run", sys.argv[2]), result.encode(), 0o600)
            print(result)
    except DeliveryError as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit("Deployment failed: " + type(error).__name__)
