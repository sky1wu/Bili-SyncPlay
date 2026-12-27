"""Safety decisions for the single-node systemd rollout. No shell or networking."""

import re
import time
from dataclasses import dataclass
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from release import DeliveryError, numbers, require


@dataclass(frozen=True)
class Live:
    pid: int
    version: str
    connections: int


def read_metrics(text, pid):
    # Missing, duplicate or nonnumeric observations must not look like zero.
    gauges = re.findall(r"^bili_syncplay_connections (.*)$", text, re.M)
    builds = re.findall(r"^bili_syncplay_build_info(.*)$", text, re.M)
    require(len(gauges) == len(builds) == 1 and pid > 1, "invalid live metrics")
    require(re.fullmatch("[0-9]+", gauges[0]), "invalid connection gauge")
    build = re.fullmatch(r'\{version="([0-9.]+)"\} 1', builds[0])
    require(build, "invalid service version")
    numbers("v" + build[1])
    return Live(pid, build[1], int(gauges[0]))


@dataclass(frozen=True)
class Policy:
    start: str
    end: str
    timezone: str
    max_connections: int

    def __post_init__(self):
        ZoneInfo(self.timezone)
        for value in (self.start, self.end):
            require(re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", value), "invalid deployment window")
        require(
            self.start != self.end
            and type(self.max_connections) is int
            and self.max_connections >= 0,
            "invalid deployment policy",
        )

    def allowed_now(self, now):
        local = now.astimezone(ZoneInfo(self.timezone))
        clock = local.strftime("%H:%M")
        if self.start < self.end:
            if not self.start <= clock < self.end:
                return False
        elif self.end <= clock < self.start:
            return False
        hour, minute = map(int, self.end.split(":"))
        end = local.replace(hour=hour, minute=minute, second=0, microsecond=0)
        if clock >= self.end:
            end += timedelta(days=1)
        # Reserve time for graceful shutdown, readiness and an emergency rollback.
        return end.timestamp() - local.timestamp() >= 420


def rollout(
    operation, target, policy, host, *, now=lambda: datetime.now().astimezone(), sleep=time.sleep
):
    require(operation in ("probe", "stage", "deploy"), "unknown operation")
    if operation == "deploy" and not policy.allowed_now(now()):
        return "outside-window"
    host.verify_release(target)
    before = host.live()
    host.ensure_unblocked()
    if operation == "probe":
        return "verified-current" if before.version == target.version else "probe-ok"
    if numbers("v" + before.version) >= numbers(target.tag):
        return "current"
    if operation == "deploy" and before.connections > policy.max_connections:
        return "busy"
    candidate = host.stage(target)
    if operation == "stage":
        return "staged"

    # Compiling or a delayed runner may have consumed the window. Sample again
    # after staging, then recheck the same process directly before activation.
    def eligible():
        live = host.live()
        require((live.pid, live.version) == (before.pid, before.version), "service changed")
        if not policy.allowed_now(now()):
            return "outside-window"
        if live.connections > policy.max_connections:
            return "busy"
        return None

    deferred = eligible()
    if deferred:
        return deferred
    sleep(60)
    host.verify_release(target)
    deferred = eligible()
    if deferred:
        return deferred
    previous = host.begin(target)
    try:
        host.activate(candidate)
        host.restart()
        host.wait_healthy(target.version, before.pid)
    except Exception:
        # No time/traffic gate on rollback. Keep the interlock until a human
        # checks the failure, including when the old process was restored.
        try:
            host.restore(previous)
            host.restart()
            host.wait_healthy(before.version, None)
        except Exception:
            raise DeliveryError("rollback failed") from None
        raise DeliveryError("rolled back") from None
    host.finish()
    return "deployed"
