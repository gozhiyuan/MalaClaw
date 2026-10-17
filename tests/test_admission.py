import multiprocessing as mp
import os
import time
from pathlib import Path

import pytest

from malaclaw import artifacts, jobs
from malaclaw.home import get_home
from malaclaw.jobs import JobSpec, WorkspacePlan, admit
from malaclaw.store import Store


def spec(name="j", budget=None, inputs=None):
    return JobSpec(app="t", job_type=name, version="1", inputs=inputs or {"x": "1"}, adapter="script",
                   adapter_options={"argv": ["true"]}, prompt="p", workspace=WorkspacePlan(), outputs=[],
                   budget_id=budget)


def end(store, attempt_id, **fields):
    with store.tx() as c:
        store.set_attempt(c, attempt_id, phase="ended", **fields)


def test_new_run_admitted_reserved(store, home):
    a = admit(store, home, spec())
    assert a.exec_status == "running" and a.attempt_id
    att = store.get_attempt(a.attempt_id)
    assert att["phase"] == "reserved" and att["dispatch"] == "none" and att["fence"] == 1
    assert store.get_run(a.run_id)["current_fence"] == 1
    assert att["deadline_at"] > time.time() + 2000


def test_capacity_queues(store, home, monkeypatch):
    monkeypatch.setenv("MALACLAW_MAX_WORKERS", "1")
    admit(store, home, spec("a"))
    b = admit(store, home, spec("b"))
    assert (b.exec_status, b.reason, b.attempt_id) == ("queued", "capacity", None)


def test_already_active(store, home):
    a = admit(store, home, spec())
    with store.tx() as c:
        store.set_run(c, a.run_id, exec_status="interrupted")
    with pytest.raises(jobs.AlreadyActive):
        admit(store, home, spec(), run_id=a.run_id)


def test_invocation_limit_reservation(store, home):
    b = store.create_budget(None, 1, None)
    first = admit(store, home, spec("a", b))
    assert first.attempt_id
    second = admit(store, home, spec("b", b))
    assert (second.exec_status, second.reason) == ("blocked", "budget_exhausted")


def test_known_not_dispatched_releases(store, home):
    b = store.create_budget(None, 1, None)
    first = admit(store, home, spec("a", b))
    end(store, first.attempt_id, dispatch="known_not_dispatched")
    assert admit(store, home, spec("b", b)).attempt_id


def test_uncertain_does_not_release(store, home):
    b = store.create_budget(None, 1, None)
    first = admit(store, home, spec("a", b))
    end(store, first.attempt_id, dispatch="uncertain")
    second = admit(store, home, spec("b", b))
    assert (second.exec_status, second.reason) == ("blocked", "unknown_usage")
    assert first.attempt_id in store.get_run(second.run_id)["next_action"]


def test_token_budget_serialises(store, home):
    b = store.create_budget(1000, None, None)
    admit(store, home, spec("a", b))
    second = admit(store, home, spec("b", b))
    assert (second.exec_status, second.reason) == ("queued", "budget_serialised")


def test_token_budget_exhausted(store, home):
    b = store.create_budget(10, None, None)
    first = admit(store, home, spec("a", b))
    with store.tx() as c:
        store.add_usage(c, first.attempt_id, "input_tokens", 8, True)
        store.add_usage(c, first.attempt_id, "output_tokens", 4, True)
    end(store, first.attempt_id, dispatch="dispatched")
    second = admit(store, home, spec("b", b))
    assert (second.exec_status, second.reason) == ("blocked", "budget_exhausted")


def test_unknown_usage_blocks_until_accepted(store, home):
    b = store.create_budget(None, None, None)
    first = admit(store, home, spec("a", b))
    with store.tx() as c:
        store.add_usage(c, first.attempt_id, "input_tokens", 3, False)
    end(store, first.attempt_id, dispatch="dispatched")
    blocked = admit(store, home, spec("b", b))
    assert blocked.reason == "unknown_usage"
    jobs.accept_usage(store, first.attempt_id, by="tester")
    assert admit(store, home, spec("c", b)).attempt_id
    assert store.usage_for_run(first.run_id)["input_tokens"]["known"] is False


def _complete(store, home, tmp_path, a):
    d = tmp_path / "out"
    d.mkdir(exist_ok=True)
    (d / "m.md").write_text("x")
    artifacts.publish(store, home, a.run_id, a.attempt_id, d, "complete", fence=1)
    with store.tx() as c:
        store.set_attempt(c, a.attempt_id, phase="ended")
        store.set_run(c, a.run_id, exec_status="completed")


def test_reuse_identical_completed(store, home, tmp_path):
    a = admit(store, home, spec())
    _complete(store, home, tmp_path, a)
    again = admit(store, home, spec())
    assert again.reused and again.run_id == a.run_id and again.attempt_id is None


def test_reuse_skips_corrupt_artifact(store, home, tmp_path):
    a = admit(store, home, spec())
    _complete(store, home, tmp_path, a)
    sha = artifacts.latest(store, a.run_id, ("complete",))
    p = home.artifacts / sha / "m.md"
    os.chmod(p, 0o644)
    p.write_text("tampered")
    again = admit(store, home, spec())
    assert not again.reused and again.run_id != a.run_id


def test_spec_hash_ignores_budget():
    assert spec(budget="x").spec_hash() == spec(budget="y").spec_hash()
    assert spec().spec_hash() != spec("other").spec_hash()


def test_spec_json_roundtrip():
    s = spec()
    assert JobSpec.from_json(s.to_json()) == s


def _race(root, budget, name, q):
    os.environ["MALACLAW_HOME"] = root
    h = get_home()
    a = admit(Store(h), h, spec(name, budget))
    q.put(a.attempt_id is not None)


def test_concurrent_admission_processes(store, home):
    b = store.create_budget(None, 1, None)
    ctx = mp.get_context("spawn")
    q = ctx.Queue()
    ps = [ctx.Process(target=_race, args=(str(home.root), b, f"r{i}", q)) for i in range(4)]
    for p in ps:
        p.start()
    for p in ps:
        p.join(30)
    results = [q.get(timeout=5) for _ in ps]
    assert results.count(True) == 1
