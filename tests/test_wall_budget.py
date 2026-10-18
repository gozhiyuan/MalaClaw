"""F05: a wall-time budget is cumulative; concurrent admissions cannot spend the same allowance."""
import time

import pytest

from malaclaw import jobs
from test_admission import spec


def end(store, aid, active=None, **f):
    with store.tx() as c:
        if active is not None:
            store.add_usage(c, aid, "active_seconds", active, True)
        store.set_attempt(c, aid, phase="ended", **f)


def test_concurrent_admissions_cannot_double_allocate(store, home, monkeypatch):
    monkeypatch.setenv("MALACLAW_MAX_WORKERS", "2")
    b = store.create_budget(None, None, 100)
    a1 = jobs.admit(store, home, spec("a", b))
    a2 = jobs.admit(store, home, spec("b", b))
    assert a1.attempt_id and (a2.exec_status, a2.reason) == ("queued", "budget_serialised")


def test_unused_allowance_is_recovered(store, home):
    b = store.create_budget(None, None, 100)
    a1 = jobs.admit(store, home, spec("a", b))
    end(store, a1.attempt_id, active=30, dispatch="dispatched")
    a2 = jobs.admit(store, home, spec("b", b))
    att = store.get_attempt(a2.attempt_id)
    assert 65 <= att["deadline_at"] - att["reserved_at"] <= 70


def test_uncertain_worker_holds_the_budget(store, home):
    b = store.create_budget(None, None, 100)
    a1 = jobs.admit(store, home, spec("a", b))
    with store.tx() as c:
        store.set_attempt(c, a1.attempt_id, phase="uncertain", dispatch="dispatched")
    a2 = jobs.admit(store, home, spec("b", b))
    assert a2.attempt_id is None and a2.reason == "budget_serialised"


def test_settled_worker_is_charged_its_allocation_as_unknown(store, home):
    b = store.create_budget(None, None, 100)
    a1 = jobs.admit(store, home, spec("a", b))
    with store.tx() as c:
        store.set_attempt(c, a1.attempt_id, phase="uncertain", dispatch="dispatched",
                          started_at=time.time() - 40)
    assert jobs.settle(store, home, a1.attempt_id, by="me") == "settled"
    u = store.usage_for_run(a1.run_id)["active_seconds"]
    assert u["known"] is False and u["value"] >= 40


def test_exhausted_wall_budget_blocks(store, home):
    b = store.create_budget(None, None, 100)
    a1 = jobs.admit(store, home, spec("a", b))
    end(store, a1.attempt_id, active=100, dispatch="dispatched")
    a2 = jobs.admit(store, home, spec("b", b))
    assert (a2.exec_status, a2.reason) == ("blocked", "budget_exhausted")
