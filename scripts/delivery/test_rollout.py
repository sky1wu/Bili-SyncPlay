import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from deploy import send
from host import Host, parse
from release import DeliveryError, Release
from rollout import Live, Policy, read_metrics, rollout

TARGET = Release("v1.4.0", "a" * 40, [])
WINDOW = Policy("01:00", "03:00", "Asia/Shanghai", 9)
AT = datetime(2026, 12, 27, 17, 45, tzinfo=timezone.utc)
HEALTHY = Live(10, "1.3.7", 9)


class Node:
    def __init__(self, readings):
        self.readings = iter(readings)
        self.events = []
        self.fail = set()

    def record(self, name):
        self.events.append(name)
        if name in self.fail:
            raise RuntimeError(name)

    def verify_release(self, target):
        self.record("verify")

    def ensure_unblocked(self):
        self.record("lock")

    def live(self):
        self.record("sample")
        return next(self.readings)

    def stage(self, target):
        self.record("stage")
        return "new"

    def begin(self, target):
        self.record("begin")
        return "previous"

    def activate(self, path):
        self.record("activate " + path)

    def restore(self, previous):
        self.record("restore " + previous)

    def restart(self):
        self.record("restart")

    def wait_healthy(self, version, old_pid):
        self.record("healthy " + version)

    def finish(self):
        self.record("finish")


class RolloutTests(unittest.TestCase):
    def execute(self, host, action="deploy", times=None):
        samples = iter(times or [AT] * 3)
        return rollout(
            action,
            TARGET,
            WINDOW,
            host,
            now=lambda: next(samples),
            sleep=lambda n: host.record(f"wait {n}"),
        )

    def test_real_gauge_zero_and_malformed_values(self):
        build = 'bili_syncplay_build_info{version="1.3.7"} 1\n'
        conn = "bili_syncplay_connections "
        self.assertEqual(read_metrics(build + conn + "0\n", 15), Live(15, "1.3.7", 0))
        for value in ("", "-1", "NaN", "3.2", "2\n" + conn + "2"):
            with self.subTest(value=value), self.assertRaises(DeliveryError):
                read_metrics(build + conn + value, 15)
        with self.assertRaises(DeliveryError):
            read_metrics(conn + "0", 15)

        with self.assertRaises(DeliveryError):
            read_metrics(build + conn + "1\nbili_syncplay_build_info{} 0", 15)

    def test_probe_confirms_the_exact_target_only(self):
        for version, outcome in (
            ("1.3.7", "probe-ok"),
            ("1.4.0", "verified-current"),
            ("1.5.0", "probe-ok"),
        ):
            host = Node([Live(10, version, 25)])
            self.assertEqual(self.execute(host, "probe"), outcome)
            self.assertEqual(host.events, ["verify", "sample", "lock"])

    def test_cross_midnight_and_end_margin(self):
        night = Policy("23:30", "01:00", "UTC", 0)
        self.assertTrue(night.allowed_now(AT.replace(hour=23, minute=30)))
        self.assertTrue(night.allowed_now(AT.replace(hour=0, minute=50)))
        self.assertFalse(night.allowed_now(AT.replace(hour=0, minute=55)))
        self.assertFalse(night.allowed_now(AT.replace(hour=1, minute=0)))
        for invalid in (
            ("01:00", "01:00", 0),
            ("27:30", "02:00", 1),
            ("01:00", "02:00", -1),
            ("01:00", "02:00", True),
        ):
            with self.assertRaises(DeliveryError):
                Policy(invalid[0], invalid[1], "UTC", invalid[2])

    def test_no_ssh_operation_can_force_a_switch(self):
        for op in ("probe", "stage"):
            node = Node([HEALTHY])
            self.assertIn(self.execute(node, op), {"staged", "probe-ok"})
            self.assertNotIn("restart", node.events)
        for invalid in ("force", "restart", "probe;id", "deploy --skip"):
            with self.assertRaises(DeliveryError):
                parse(invalid + " v1.4.0 " + TARGET.sha)
        with self.assertRaises(DeliveryError):
            parse("deploy v1.4.0 HEAD")

    def test_upgrade_never_downgrades(self):
        for v in ("1.4.0", "1.10.0", "2.0.0"):
            node = Node([Live(10, v, 0)])
            self.assertEqual(self.execute(node), "current")
            self.assertNotIn("stage", node.events)

    def test_time_and_gauge_are_rechecked_after_staging_and_waiting(self):
        for pos in range(3):
            readings = [HEALTHY] * 3
            readings[pos] = Live(10, "1.3.7", 10)
            node = Node(readings)
            self.assertEqual(self.execute(node), "busy")
            self.assertNotIn("begin", node.events)
            times = [AT] * 3
            times[pos] += timedelta(hours=2)
            node = Node([HEALTHY] * 3)
            self.assertEqual(self.execute(node, times=times), "outside-window")
            self.assertNotIn("begin", node.events)

    def test_fail_closed_before_switch(self):
        for fault in ("sample", "verify", "lock", "stage", "begin"):
            node = Node([HEALTHY] * 3)
            node.fail.add(fault)
            with self.assertRaises(RuntimeError):
                self.execute(node)
            self.assertNotIn("restart", node.events)
        node = Node([HEALTHY, HEALTHY, Live(11, "1.3.7", 1)])
        with self.assertRaisesRegex(DeliveryError, "service changed"):
            self.execute(node)
        self.assertNotIn("begin", node.events)

    def test_one_switch_after_rechecking_the_latest_release(self):
        node = Node([HEALTHY] * 3)
        self.assertEqual(self.execute(node), "deployed")
        self.assertEqual(
            node.events,
            [
                "verify",
                "sample",
                "lock",
                "stage",
                "sample",
                "wait 60",
                "verify",
                "sample",
                "begin",
                "activate new",
                "restart",
                "healthy 1.4.0",
                "finish",
            ],
        )

    def test_rollback_checks_the_previous_version_and_never_clears_the_interlock(self):
        for fault in ("activate new", "healthy 1.4.0"):
            node = Node([HEALTHY] * 3)
            node.fail.add(fault)
            with self.assertRaisesRegex(DeliveryError, "rolled back"):
                self.execute(node)
            self.assertEqual(node.events[-3:], ["restore previous", "restart", "healthy 1.3.7"])
        node = Node([HEALTHY] * 3)
        node.fail.update(["healthy 1.4.0", "healthy 1.3.7"])
        with self.assertRaisesRegex(DeliveryError, "rollback failed"):
            self.execute(node)
        self.assertNotIn("finish", node.events)

    def test_dropin_rollback_restores_exact_file_or_original_service(self):
        config = dict(unit="bili-syncplay-test.service", port=8787, minimum_tag=TARGET.tag)
        with TemporaryDirectory() as d, patch("host.ROOT", Path(d)):
            host = Host(config)
            host.dropin = Path(d, "unit.d", "managed.conf")
            host.dropin.parent.mkdir()
            for original in (None, b"# Managed by bsp-delivery\n[Service]\nExecStart=/old\n"):
                if original:
                    host.dropin.write_bytes(original)
                old = host.begin(TARGET)
                host.activate(Path("/test/release"))
                self.assertIn("/test/release/server/dist/index.js", host.dropin.read_text())
                host.restore(old)
                self.assertEqual(
                    host.dropin.read_bytes() if host.dropin.exists() else None, original
                )
                with self.assertRaises(DeliveryError):
                    host.ensure_unblocked()
                host.finish()
            host.dropin.write_text("not managed")
            with self.assertRaises(DeliveryError):
                host.begin(TARGET)

    def test_client_pins_host_and_only_sends_a_typed_request(self):
        env = {
            "BSP_SSH_HOST": "example.invalid",
            "BSP_SSH_HOST_KEY": "ssh-ed25519 ZmFrZQ==",
            "BSP_SSH_PRIVATE_KEY": "fixture-only",
        }
        with patch("deploy.subprocess.run") as invoke:
            invoke.return_value.stdout = "staged\n"
            invoke.return_value.returncode = 0
            self.assertEqual(send("stage", TARGET, env), "staged")
            args, kw = invoke.call_args
            self.assertIn("StrictHostKeyChecking=yes", args[0])
            self.assertNotIn("fixture-only", str(args) + str(kw))
            self.assertEqual(kw["input"], "stage v1.4.0 " + TARGET.sha + "\n")
            invoke.return_value.stdout = "unexpected host output"
            with self.assertRaises(DeliveryError):
                send("probe", TARGET, env)
