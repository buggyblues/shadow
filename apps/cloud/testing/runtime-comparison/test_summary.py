"""Regression tests for the denominator, latency units, and cost model."""

import unittest

from summary import aggregate, pct


class SummaryTests(unittest.TestCase):
    def test_failed_launch_is_not_an_instant_success(self):
        row = {
            "runtime": "test",
            "n": 2,
            "cpu": 12,
            "elapsed": 9,
            "peakMiB": 100,
            "idleMiB": 80,
            "jobs": [
                {"ok": False, "error": "timeout"},
                {"ok": True, "paint": 2, "echo": 4, "extraFilter": None},
            ],
        }
        result = aggregate([row], False, 2)
        self.assertEqual(result["costPer1000"], 5)
        self.assertEqual(result["cpuPerSuccess"], 12)
        self.assertEqual(result["p50"], 4)
        self.assertEqual(result["success"], 1)
        self.assertIsNone(result["oomKills"])
        self.assertEqual(result["errors"], {"timeout": 1})

    def test_unavailable_is_not_free(self):
        row = {
            "runtime": "test",
            "n": 1,
            "cpu": 1,
            "elapsed": 4,
            "peakMiB": 80,
            "idleMiB": 0,
            "jobs": [{"ok": False, "error": "timeout"}],
        }
        result = aggregate([row], False, 1)
        self.assertIsNone(result["costPer1000"])
        self.assertIsNone(result["p95"])
        self.assertEqual(result["perSecond"], 0)

    def test_warm_counts_sequences_not_calls(self):
        row = {
            "runtime": "test",
            "n": 1,
            "cpu": 1,
            "elapsed": 1.8,
            "peakMiB": 80,
            "idleMiB": 70,
            "idleCores": 0.3,
            "jobs": [{"steps": [[0.1] * 6, [0.2] * 6]}],
        }
        result = aggregate([row], True, 2)
        self.assertEqual(result["success"], 2)
        self.assertEqual(result["total"], 5)
        self.assertEqual(result["p95"], 1.2)
        self.assertEqual(result["costPer1000"], 0.5)

    def test_nearest_rank(self):
        self.assertEqual(pct(list(range(1, 101)), 0.95), 95)
        self.assertIsNone(pct([], 0.95))


if __name__ == "__main__":
    unittest.main()
