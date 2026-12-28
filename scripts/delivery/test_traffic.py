import json
import unittest
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from host import Host, parse
from release import DeliveryError
from rollout import Live, Policy, rollout
from test_rollout import AT, TARGET, Node
from traffic import MIN_SAMPLES, SLOT_SECONDS, SLOTS, ceiling, record

POLICY = Policy("01:00", "03:00", "Asia/Shanghai", low_percentile=5)
SLOT = int(AT.timestamp()) // SLOT_SECONDS


def samples(low=18, high=80, length=SLOTS):
    return [[SLOT - n, low if n <= 20 else high] for n in range(length, 0, -1)]


class TrafficTests(unittest.TestCase):
    def test_one_limit_mode_only(self):
        for kwargs in (
            {},
            {"max_connections": 0, "low_percentile": 5},
            {"low_percentile": 0},
            {"low_percentile": 50},
            {"low_percentile": True},
            {"low_percentile": "5"},
        ):
            with self.subTest(kwargs=kwargs), self.assertRaises(DeliveryError):
                Policy("01:00", "02:00", "UTC", **kwargs)

    def test_nearest_rank_and_sustained_traffic_guard(self):
        at = AT.timestamp()
        rows = [[SLOT - SLOTS + n, n + 1] for n in range(SLOTS)]
        self.assertEqual(ceiling(rows, at, 5), 8)
        self.assertEqual(ceiling(samples(low=120, high=500), at, 5), 120)
        self.assertEqual(ceiling(samples(low=45, high=61), at, 5), 30)
        flat = samples(low=50, high=50)
        flat[-1][1] = 9999
        self.assertEqual(ceiling(flat, at, 5), 25)
        self.assertEqual(ceiling(samples(0, 0), at, 5), 0)

    def test_coverage_freshness_and_partial_slot(self):
        now = AT.timestamp()
        enough = samples(length=MIN_SAMPLES)
        self.assertEqual(ceiling(enough, now, 5), 18)
        for insufficient in ([], enough[1:], samples()[:-1], samples()[1:] + [[SLOT + 1, 5]]):
            self.assertIsNone(ceiling(insufficient, now, 5))
        self.assertIsNone(ceiling(samples(), now + SLOT_SECONDS, 5))
        self.assertEqual(ceiling(enough + [[SLOT, 800]], now, 5), 18)
        self.assertIsNone(ceiling(samples()[:-1] + [[SLOT, 0]], now, 5))

    def test_history_is_bounded_and_repeated_sampling_does_not_add_weight(self):
        rows = []
        for n in range(SLOTS * 2):
            rows = record(rows, n * SLOT_SECONDS, n)
        self.assertEqual(len(rows), SLOTS + 1)
        self.assertEqual(rows[0], [SLOTS - 1, SLOTS - 1])
        again = record(rows, (2 * SLOTS - 1) * SLOT_SECONDS + 10, 12)
        self.assertEqual(again[:-1], rows[:-1])
        self.assertEqual(again[-1][1], 12)
        with self.assertRaises(DeliveryError):
            record(rows, 1, 1)
        for invalid in (None, {}, [1], [[1, -1]], [[1, True]], [[1, 1], [1, 2]], [[2, 0], [1, 2]]):
            with self.assertRaises(DeliveryError):
                ceiling(invalid, AT.timestamp(), 5)

    def test_sample_only_writes_a_private_slot_and_count(self):
        with TemporaryDirectory() as tmp, patch("host.ROOT", Path(tmp)):
            host = Host(
                {"unit": "bili-syncplay-example.service", "minimum_tag": TARGET.tag, "port": 8787}
            )
            with (
                patch.object(host, "live", return_value=Live(34, "1.1.1", 42)),
                patch("host.time.time", return_value=AT.timestamp()),
            ):
                host.sample()
                host.sample()
            self.assertEqual(host.history(), [[SLOT, 42]])
            self.assertEqual(host.traffic.stat().st_mode & 0o777, 0o600)
            before = host.traffic.read_bytes()
            with (
                patch.object(host, "live", side_effect=RuntimeError),
                self.assertRaises(RuntimeError),
            ):
                host.sample()
            self.assertEqual(host.traffic.read_bytes(), before)
            host.traffic.write_text("broken")
            with self.assertRaises(json.JSONDecodeError):
                host.history()
        with self.assertRaises(DeliveryError):
            parse("sample " + TARGET.tag + " " + TARGET.sha)

    def test_all_three_checks_use_fresh_history_and_can_only_tighten(self):
        def run(counts, history, expected):
            host = Node(Live(10, "1.3.7", n) for n in counts)
            times = iter([AT, AT + timedelta(seconds=15), AT + timedelta(seconds=75)])
            with patch.object(host, "history", create=True, side_effect=history):
                outcome = rollout(
                    "deploy",
                    TARGET,
                    POLICY,
                    host,
                    now=lambda: next(times),
                    sleep=lambda n: host.record(f"wait {n}"),
                )
            self.assertEqual(outcome, expected)
            self.assertEqual("begin" in host.events, expected == "deployed")
            self.assertEqual("restart" in host.events, expected == "deployed")

        normal = samples()
        for pos in range(3):
            history = [normal] * 3
            history[pos] = []
            run([1] * 3, history, "waiting-history")
            counts = [18] * 3
            counts[pos] = 19
            run(counts, [normal] * 3, "busy")
        run([17, 17, 20], [normal, normal, samples(25)], "busy")
        run([17, 17, 17], [normal, normal, samples(16)], "busy")
        run([118, 120, 119], [samples(120, 500)] * 3, "deployed")
