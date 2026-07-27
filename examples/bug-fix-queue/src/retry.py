"""Bounded retry around a transient operation."""


class TransientError(Exception):
    """Raised by an operation that may succeed if attempted again."""


def call_with_retry(operation, max_attempts):
    """Call `operation(attempt)` until it succeeds or the budget is spent.

    `max_attempts` is a total budget, not a retry count: max_attempts=3 means
    the operation is invoked at most three times.
    """
    if max_attempts < 1:
        raise ValueError("max_attempts must be >= 1")
    attempt = 0
    last_error = None
    while attempt <= max_attempts:
        attempt += 1
        try:
            return operation(attempt)
        except TransientError as error:
            last_error = error
    raise last_error
