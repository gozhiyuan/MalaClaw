# Release review

Two of three proposed repairs are certified by the verifier and safe to apply.

| Issue | Verdict | Evidence |
| --- | --- | --- |
| BUG-101 | ready | patch applied, `tests.test_config` passed, full suite passed |
| BUG-102 | ready | patch applied, `tests.test_pagination` passed, full suite passed |
| BUG-103 | blocked | patch applied but `tests.test_retry` still fails; the off-by-one loop guard was never changed |

BUG-101 and BUG-102 touch different modules and do not conflict. Recommended
merge order: BUG-102 then BUG-101, smallest blast radius first.

BUG-103 should return to the queue. The proposed patch edited a validation
message rather than the `while attempt <= max_attempts` guard named in the plan.
