"""Reservation policy checks; no decision engine, API or bank writes."""

import unittest

from tagger_ledger import Budget


class Queue:
    def __init__(self, **meta):
        self.meta = meta

    def meta_get(self, key):
        return self.meta.get(key)

    def meta_set(self, key, value):
        self.meta[key] = value


class BudgetTests(unittest.TestCase):
    def test_unlimited_survives_new_runner_and_preserves_history(self):
        queue = Queue(drain_budget_mode="unlimited", drain_spent_usd="9.976")
        for _ in range(2):
            budget = Budget(queue, 10.0)
            self.assertEqual(budget.reserve(100000), (True, 0.0))
            budget.settle(0, 0.001)
            self.assertEqual(queue.meta_get("drain_spent_usd"), "9.976")
            self.assertEqual(queue.meta_get("drain_budget_usd"), "unlimited")

    def test_unset_mode_keeps_existing_limit(self):
        queue = Queue(drain_spent_usd="9.976")
        budget = Budget(queue, 10.0)
        self.assertFalse(budget.reserve(100)[0])
        self.assertEqual(queue.meta_get("drain_spent_usd"), "9.976")

    def test_explicit_capped_mode_can_be_restored(self):
        queue = Queue(drain_budget_mode="unlimited", drain_spent_usd="9.976")
        Budget(queue, 10.0)
        queue.meta_set("drain_budget_mode", "capped")
        budget = Budget(queue, 10.0)
        self.assertEqual(queue.meta_get("drain_budget_usd"), "10.0")
        self.assertFalse(budget.reserve(100)[0])

    def test_capped_reserve_and_settle_still_work(self):
        queue = Queue()
        budget = Budget(queue, 1.0)
        self.assertEqual(budget.reserve(100), (True, 0.2))
        budget.settle(0.2, 0.01)
        self.assertAlmostEqual(budget.spent(), 0.01)

    def test_unknown_mode_is_not_silently_unlimited(self):
        queue = Queue(drain_budget_mode="unlimted")
        with self.assertRaises(ValueError):
            Budget(queue, 10.0)


if __name__ == "__main__":
    unittest.main()
