import unittest

from src.retry import TransientError, call_with_retry


class CallWithRetryTest(unittest.TestCase):
    def test_spends_exactly_the_attempt_budget(self):
        # BUG-103: max_attempts is a total budget, so an always-failing
        # operation must be invoked three times, not four.
        seen = []

        def always_fails(attempt):
            seen.append(attempt)
            raise TransientError("still failing")

        with self.assertRaises(TransientError):
            call_with_retry(always_fails, max_attempts=3)
        self.assertEqual(seen, [1, 2, 3])

    def test_returns_the_first_success(self):
        def succeeds_on_second(attempt):
            if attempt < 2:
                raise TransientError("not yet")
            return "ok"

        self.assertEqual(call_with_retry(succeeds_on_second, max_attempts=3), "ok")

    def test_single_attempt_budget_calls_once(self):
        seen = []

        def always_fails(attempt):
            seen.append(attempt)
            raise TransientError("nope")

        with self.assertRaises(TransientError):
            call_with_retry(always_fails, max_attempts=1)
        self.assertEqual(seen, [1])


if __name__ == "__main__":
    unittest.main()
