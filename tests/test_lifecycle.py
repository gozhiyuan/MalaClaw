import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from malaclaw import artifacts, jobs, procs
from malaclaw.supervise import Supervisor
from helpers import make_attempt, make_run
from test_supervise import spec

DEAD = 99999999


def _run_with_spec(store, run_id, s=None):
    make_run(store, run_id)
    with store.tx() as c:
        store.set_run(c, run_id, spec_json=(s or spec()).to_json())
    return run_id


def test_reserved_young_left_alone(store, home):
    run = _run_with_spec(store, "r1")
    make_attempt(store, run, "a1", phase="reserved")
    assert jobs.reconcile(store, home) == []
    assert store.get_attempt("a1")["phase"] == "reserved"


def test_reserved_old_released(store, home):
    run = _run_with_spec(store, "r1")
    make_attempt(store, run, "a1", phase="reserved", reserved_at=time.time() - 120)
    jobs.reconcile(store, home)
    a = store.get_attempt("a1")
    assert (a["phase"], a["dispatch"], a["outcome"]) == ("ended", "known_not_dispatched", "spawn_lost")


def test_starting_with_live_supervisor_left_alone(store, home):
    run = _run_with_spec(store, "r1")
    make_attempt(store, run, "a1", phase="starting", sup_pid=os.getpid(), sup_start=procs.start_time(os.getpid()))
    jobs.reconcile(store, home)
    assert store.get_attempt("a1")["phase"] == "starting"


def test_starting_with_dead_supervisor_is_not_dispatched(store, home):
    run = _run_with_spec(store, "r1")
    make_attempt(store, run, "a1", phase="starting", sup_pid=DEAD, sup_start="x")
    jobs.reconcile(store, home)
    a = store.get_attempt("a1")
    assert (a["phase"], a["dispatch"], a["outcome"]) == ("ended", "known_not_dispatched", "spawn_lost")
    assert store.get_run(run)["reason"] == "spawn_lost"


def test_running_both_dead_uses_events(store, home, tmp_path):
    run = _run_with_spec(store, "r1")
    wd = home.attempts / "a1"
    (wd / "out").mkdir(parents=True)
    make_attempt(store, run, "a1", phase="running", dispatch="dispatched", sup_pid=DEAD, sup_start="x",
                 worker_pid=DEAD, worker_pgid=DEAD, worker_start="y", workdir=str(wd))
    jobs.reconcile(store, home)
    a = store.get_attempt("a1")
    assert (a["phase"], a["outcome"]) == ("ended", "lost")
    assert store.get_run(run)["reason"] == "worker_lost"


def test_supervisor_killed_worker_alive_is_terminated(store, home):
    adm = jobs.submit(spec("sleeper.py", wall=120), home=home)
    deadline = time.time() + 15
    while store.get_attempt(adm.attempt_id)["phase"] != "running" and time.time() < deadline:
        time.sleep(0.1)
    a = store.get_attempt(adm.attempt_id)
    os.kill(a["sup_pid"], signal.SIGKILL)
    time.sleep(0.5)
    jobs.reconcile(store, home)
    assert not procs.alive(a["worker_pid"], a["worker_start"])
    a = store.get_attempt(adm.attempt_id)
    assert (a["phase"], a["outcome"]) == ("ended", "lost")
    assert store.get_run(adm.run_id)["exec_status"] == "interrupted"


def test_cancel_running(store, home):
    adm = jobs.submit(spec("sleeper.py", wall=120), home=home)
    t = time.time()
    jobs.cancel(store, home, adm.run_id)
    r = jobs.wait_run(store, adm.run_id, timeout=20)
    assert (r["exec_status"], r["reason"]) == ("cancelled", "cancelled")
    assert time.time() - t < 15


def test_cancel_pid_reuse_signals_nothing(store, home):
    run = _run_with_spec(store, "r1")
    p = subprocess.Popen(["sleep", "30"], start_new_session=True)
    try:
        make_attempt(store, run, "a1", phase="running", dispatch="dispatched", sup_pid=DEAD, sup_start="x",
                     worker_pid=p.pid, worker_pgid=p.pid, worker_start="Thu Jan  1 00:00:00 1970")
        jobs.cancel(store, home, run)
        time.sleep(0.3)
        assert p.poll() is None  # the reused pid belongs to someone else and is never signalled
        a = store.get_attempt("a1")
        assert (a["phase"], a["outcome"], a["dispatch"]) == ("ended", "cancelled", "dispatched")
        assert store.usage_for_run(run)["input_tokens"]["known"] is False  # no launch record: conservative
    finally:
        p.kill()
        p.wait()


def test_cancel_queued_run(store, home):
    run = _run_with_spec(store, "r1")
    with store.tx() as c:
        store.set_run(c, run, exec_status="queued", reason="capacity")
    jobs.cancel(store, home, run)
    assert store.get_run(run)["exec_status"] == "cancelled"


def test_concurrent_resume_one_admitted(store, home):
    adm = jobs.submit(spec("sleeper.py", wall=2), home=home, wait=True, timeout=30)
    assert store.get_run(adm.run_id)["exec_status"] == "interrupted"
    results = []

    def go():
        try:
            results.append(jobs.resume(store, home, adm.run_id).attempt_id)
        except (jobs.AlreadyActive, jobs.NotResumable) as e:
            results.append(type(e).__name__)

    ts = [threading.Thread(target=go) for _ in range(2)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert sum(1 for r in results if r and r.startswith("att-")) == 1
    jobs.cancel(store, home, adm.run_id)
    jobs.wait_run(store, adm.run_id, timeout=20)


def test_resume_seeds_out_from_partial(store, home):
    adm = jobs.submit(spec("sleeper.py", wall=2), home=home, wait=True, timeout=30)
    assert artifacts.latest(store, adm.run_id, ("partial",))
    new = jobs.resume(store, home, adm.run_id, continuation_note="finish it")
    wd = Path(store.get_attempt(new.attempt_id)["workdir"])
    assert (wd / "out" / "started.txt").read_text() == "started"
    assert (wd / "CONTINUE.md").read_text() == "finish it"
    assert not (wd / "out" / "manifest.json").exists()
    jobs.cancel(store, home, adm.run_id)
    jobs.wait_run(store, adm.run_id, timeout=20)


def test_resume_completed_not_allowed(store, home):
    adm = jobs.submit(spec(), home=home, wait=True, timeout=30)
    with pytest.raises(jobs.NotResumable):
        jobs.resume(store, home, adm.run_id)


def test_resume_with_new_budget(store, home):
    b1 = store.create_budget(None, 1, None)
    b2 = store.create_budget(None, 5, None)
    s = spec("sleeper.py", wall=2)
    s.budget_id = b1
    adm = jobs.submit(s, home=home, wait=True, timeout=30)
    with pytest.raises(jobs.NotResumable):
        pass_through = jobs.resume(store, home, adm.run_id)
        if pass_through.attempt_id is None:
            raise jobs.NotResumable("blocked")
    new = jobs.resume(store, home, adm.run_id, budget_id=b2)
    assert new.attempt_id
    jobs.cancel(store, home, adm.run_id)
    jobs.wait_run(store, adm.run_id, timeout=20)


def test_status_reports_corrupt_artifact(store, home):
    adm = jobs.submit(spec(), home=home, wait=True, timeout=30)
    sha = artifacts.latest(store, adm.run_id, ("complete",))
    p = home.artifacts / sha / "result.txt"
    os.chmod(p, 0o644)
    p.write_text("tampered")
    st = jobs.status(store, home, adm.run_id)
    assert (st["run"]["exec_status"], st["run"]["reason"]) == ("blocked", "artifact_corrupt")
