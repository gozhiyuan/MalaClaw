"""Recovery and publication boundaries of the Orca backend: cancel against a racing start, recovery claims under
an inconclusive liveness probe, reconciliation from an incomplete or ambiguous inventory, gaps recorded during
finalization, stop receipts, the staged copy, and attempts recorded by an earlier version. Fake Orca and a mocked
process table throughout; nothing is ever signalled and no attempt is ever started twice."""

import json
import os
import sqlite3
import time
from pathlib import Path

import pytest

from fakes import fake_orca
from fakes.fake_scan import OrcaStateScanner
from malaclaw import artifacts, procs, quarantine, staging, sweep
from malaclaw.backends import orca as orca_backend
from malaclaw.backends.orca import OrcaBackend
from malaclaw.store import Store
from test_orca_backend import Env


@pytest.fixture
def env(home, store, tmp_path, fake_bin, monkeypatch):
    scanner = OrcaStateScanner(Path(os.environ["FAKE_ORCA_STATE"]))
    monkeypatch.setattr(sweep, "default_scanner", lambda: scanner)
    monkeypatch.setattr(sweep, "spawn_watcher", lambda home_, attempt: None)
    monkeypatch.setenv("MALACLAW_OBSERVE_INTERVAL", "3600")
    e = Env(home, store, tmp_path)
    e.scanner = scanner
    return e


def reserved(env):
    """A run whose attempt is admitted and `reserved`: its start command has not reached the write-ahead yet."""
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(OrcaBackend, "start", lambda self, run_id, attempt_id, spec, stage: self.handle(attempt_id))
        res = env.start()
    assert env.attempt(res["run"])["phase"] == "reserved"
    return res


# -- cancel and dead reservations: compare-and-transition from `reserved` -------------------------------------------

def test_cancel_paused_after_its_read_cannot_release_a_start_that_crossed_the_write_ahead(env, monkeypatch):
    res = reserved(env)
    real = env.store.live_attempt

    def read_then_start_crosses(run_id):
        row = real(run_id)  # cancel has read `reserved` ...
        with env.store.tx() as c:  # ... and the start commits its write-ahead record before cancel writes
            c.execute("UPDATE attempts SET phase='dispatching' WHERE id=?", (res["attempt"],))
        return row

    monkeypatch.setattr(env.store, "live_attempt", read_then_start_crosses)
    out = OrcaBackend(env.store, env.home).cancel_run(res["run"])
    assert out.startswith("start_in_flight")
    a = env.attempt(res["run"])
    assert a["phase"] == "dispatching" and a["dispatch"] != "known_not_dispatched"
    with env.store.read() as c:
        assert orca_backend.live_attempts(c) == 1  # the slot stays held


def test_a_dead_reservation_is_closed_only_from_reserved(env):
    res = reserved(env)
    a = env.attempt(res["run"])
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET sup_start='no longer running', phase='dispatching' WHERE id=?", (a["id"],))
    stale = {**a, "sup_start": "no longer running"}  # read while still `reserved`
    assert OrcaBackend(env.store, env.home).close_dead_reservation(stale) is False
    assert env.attempt(res["run"])["phase"] == "dispatching"


def test_a_reservation_whose_starter_cannot_be_probed_is_left_alone(env, monkeypatch):
    res = reserved(env)
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET sup_start='no longer running' WHERE id=?", (res["attempt"],))
    monkeypatch.setattr(procs, "liveness", lambda pid, start: "unknown")
    assert env.collect(res["run"]) == {"result": "in_flight"}
    assert env.attempt(res["run"])["phase"] == "reserved"


# -- recovery claims: an inconclusive probe never replaces a live holder --------------------------------------------

def test_a_failed_process_probe_never_takes_the_claim_from_the_original_sender(env, monkeypatch):
    env.script(start="drop")
    res = env.start()
    with env.store.tx() as c:  # the original sender still holds the claim
        c.execute("INSERT INTO recovery_claims VALUES(?,?,?,?,?)",
                  (res["attempt"], "start:still-sending", 99999, "Thu Dec 17 09:00:00 2026", time.time()))
    monkeypatch.setattr(procs, "liveness", lambda pid, start: "unknown")  # e.g. ps failed or timed out
    assert OrcaBackend(env.store, env.home).reconcile(res["attempt"]) == "locked"
    a = env.attempt(res["run"])
    assert a["phase"] == "uncertain" and env.handle(res["run"])["dispatch_id"] is None
    assert quarantine.get(env.store, res["attempt"]) is None
    with env.store.read() as c:
        assert c.execute("SELECT owner FROM recovery_claims").fetchone()["owner"] == "start:still-sending"


def test_transitions_are_fenced_on_owning_the_claim(env):
    env.script(start="drop")
    res = env.start()
    b = OrcaBackend(env.store, env.home)
    h = b.handle(res["attempt"])
    with env.store.tx() as c:
        c.execute("INSERT OR REPLACE INTO recovery_claims VALUES(?,?,?,?,?)",
                  (res["attempt"], "reconcile:someone-else", os.getpid(), "x", time.time()))
    d = env.state()["dispatches"][-1]["dispatchId"]
    b._adopt(h, d, token="reconcile:mine")
    assert env.attempt(res["run"])["phase"] == "uncertain"
    assert b._quarantine(h, "observation_gap", ["x: y"], token="reconcile:mine")["result"] == "locked"
    assert quarantine.get(env.store, res["attempt"]) is None


def test_the_start_is_not_sent_once_its_claim_was_taken(env, monkeypatch):
    real = OrcaBackend._holds
    monkeypatch.setattr(OrcaBackend, "_holds", staticmethod(lambda c, attempt_id, token: False if token and
                                                            token.startswith("start:") else real(c, attempt_id,
                                                                                                 token)))
    res = env.start()
    assert env.calls("worker-start") == [] and env.attempt(res["run"])["phase"] == "dispatching"


def test_procs_liveness_answers_unknown_rather_than_dead_when_it_cannot_tell(monkeypatch):
    assert procs.liveness(os.getpid(), None) == "unknown"
    assert procs.liveness(0, "x") == "unknown"
    assert procs.liveness(os.getpid(), procs.start_time(os.getpid())) == "alive"

    def broken(*a, **kw):
        raise OSError("ps unavailable")

    monkeypatch.setattr(procs.subprocess, "run", broken)
    if not procs.sys.platform.startswith("linux"):
        assert procs.liveness(os.getpid(), "Thu Dec 17 09:00:00 2026") == "unknown"


# -- reconciliation: complete, scoped, exactly one candidate, every field correlated --------------------------------

def lost(env):
    env.script(start="drop")
    return env.start()


@pytest.mark.parametrize("script,why", [
    ({"scope_run": "run_other"}, "covered Run"),
    ({"scope": "bound"}, "covered scope"),
    ({"drop_task_id": True}, "taskId"),
    ({"brief": "error"}, "brief unavailable"),
])
def test_an_incomplete_inventory_never_adopts(env, script, why):
    res = lost(env)
    env.script(**script)
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and any(why in r for r in out["reasons"]), out
    assert env.handle(res["run"])["dispatch_id"] is None and len(env.calls("worker-start")) == 1


@pytest.mark.parametrize("detail,why", [
    ({"id": "ctx_999999"}, "shows dispatch"),
    ({"runId": "run_other"}, "shows run"),
    ({"taskId": "task_other"}, "shows task"),
    ({"retryOfDispatchId": "ctx_elsewhere"}, "linked to another dispatch"),
])
def test_conflicting_dispatch_detail_never_adopts(env, detail, why):
    res = lost(env)
    env.script(detail=detail)
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and any(why in r for r in out["reasons"]), out


def test_a_brief_without_the_attempt_marker_never_adopts_even_without_a_request_id(env):
    res = lost(env)
    env.script(brief="missing_marker", full_request_id=False)
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and any("marker lines" in r for r in out["reasons"]), out


def test_two_candidates_quarantine_even_when_only_one_would_correlate(env):
    res = lost(env)
    task = env.handle(res["run"])["task_id"]
    env.add_dispatches(1, task=task, tag="extra")  # a second dispatch of the attempt's own Task
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and any("several new dispatches" in r for r in out["reasons"]), out
    assert [c for c in env.calls() if c[1] in ("worker-show", "brief")] == []  # never correlated one of two


def test_exactly_one_correlated_candidate_is_adopted(env):
    res = lost(env)
    assert env.collect(res["run"]) == {"result": "running"}
    assert env.handle(res["run"])["dispatch_id"] == env.state()["dispatches"][-1]["dispatchId"]
    assert any(c[1] == "brief" for c in env.calls())


# -- finalization: a gap recorded after the inventory, stop receipts -----------------------------------------------

def test_a_scan_failure_between_the_final_sweep_and_the_commit_publishes_nothing(env, monkeypatch):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    real = orca_backend.accept

    def watcher_records_a_gap_meanwhile(*a, **kw):
        with env.store.tx() as c:  # the watcher's next poll fails after the clean inventory
            rec = sweep.Record.load(c, res["attempt"])
            rec.gap("process_scan_failed: ps: operation not permitted")
            rec.save(c)
        return real(*a, **kw)

    monkeypatch.setattr(orca_backend, "accept", watcher_records_a_gap_meanwhile)
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and out["class"] == "observation_gap", out
    assert artifacts.latest(env.store, res["run"], ("complete", "partial", "validation", "rejected")) is None
    assert env.attempt(res["run"])["phase"] == "quarantined"


def test_a_gap_after_the_last_publish_quarantines_instead_of_finishing(env, monkeypatch):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    real = orca_backend.accept

    def gap_after_publish(*a, **kw):
        v = real(*a, **kw)
        with env.store.tx() as c:
            rec = sweep.Record.load(c, res["attempt"])
            rec.gap("missed_poll: 9.0s since the last poll (limit 2.0s)")
            rec.save(c)
        return v

    monkeypatch.setattr(orca_backend, "accept", gap_after_publish)
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and any(r.startswith("missed_poll") for r in out["reasons"]), out
    assert env.store.get_run(res["run"])["exec_status"] != "completed"


@pytest.mark.parametrize("reply", [{}, {"ok": True}, {"dispatchId": "ctx_other", "state": "stopped"},
                                   {"dispatchId": None, "state": "stopped"}, {"state": "abandoned"}])
def test_a_malformed_or_unfamiliar_stop_receipt_is_not_a_stop(env, reply):
    res = env.start()
    if "state" in reply and "dispatchId" not in reply:
        reply = {**reply, "dispatchId": res["dispatch"]}
    env.script(stop_reply=reply)
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET deadline_at=?", (time.time() - 1,))
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and any("stop_unconfirmed" in r for r in out["reasons"]), out
    assert artifacts.latest(env.store, res["run"], ("partial",)) is None


# -- the staged copy ---------------------------------------------------------------------------------------------

def test_short_writes_are_completed_and_the_copy_verified(tmp_path, monkeypatch):
    src = tmp_path / "run" / "a" / "out"
    src.mkdir(parents=True)
    (src / "f.txt").write_bytes(b"0123456789" * 1000)
    real = os.write
    monkeypatch.setattr(staging.os, "write", lambda fd, data: real(fd, bytes(data[:7])))
    files = staging.stage_out(tmp_path / "run", Path("a") / "out", tmp_path / "dest", None)
    staging.verify(tmp_path / "dest", files)
    assert (tmp_path / "dest" / "f.txt").read_bytes() == (src / "f.txt").read_bytes()


def test_a_write_that_makes_no_progress_is_unsafe(tmp_path, monkeypatch):
    src = tmp_path / "run" / "a" / "out"
    src.mkdir(parents=True)
    (src / "f.txt").write_text("data")
    monkeypatch.setattr(staging.os, "write", lambda fd, data: 0)
    with pytest.raises(artifacts.UnsafeArtifact, match="could not write"):
        staging.stage_out(tmp_path / "run", Path("a") / "out", tmp_path / "dest", None)


def test_a_staged_copy_that_differs_from_what_was_read_is_never_validated_or_published(env, monkeypatch):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    real = staging._write_all
    monkeypatch.setattr(staging, "_write_all", lambda fd, data, rel: real(fd, data[:-1], rel))  # a lost byte
    ran = []
    monkeypatch.setattr(orca_backend, "accept", lambda *a, **kw: ran.append(1))
    assert env.collect(res["run"]) == {"result": "unsafe_output"}
    assert ran == [] and artifacts.latest(env.store, res["run"], ("complete", "validation", "partial")) is None


def test_verify_refuses_extra_missing_and_changed_files(tmp_path):
    d = tmp_path / "d"
    d.mkdir()
    (d / "a").write_text("a")
    good = staging.verify(d, {"a": __import__("hashlib").sha256(b"a").hexdigest()})
    assert good is None
    for manifest in ({}, {"a": "0" * 64}, {"a": __import__("hashlib").sha256(b"a").hexdigest(), "b": "0" * 64}):
        with pytest.raises(artifacts.UnsafeArtifact, match="does not match"):
            staging.verify(d, manifest)


# -- attempts recorded by the base revision --------------------------------------------------------------------------

BASE_ATTEMPT_HANDLE = {"run_id": None, "attempt_id": None, "dispatch_id": None, "task_id": "task_000001",
                       "stage": None, "known_dispatches": [], "predecessor": None, "request_id": None,
                       "job": None}


def test_an_attempt_left_starting_by_the_base_revision_is_quarantined_without_replay(env, tmp_path):
    """The base revision wrote `starting` before worker-start and kept no start record. After an upgrade the
    attempt must not strand the queue: it is quarantined (never replayed, never started again) and holds the slot
    until an approved settlement."""
    res = reserved(env)
    h = json.loads(env.attempt(res["run"])["backend_handle"])
    h.pop("request_id", None)  # the base revision kept none
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET phase='starting', sup_start='no longer running', backend_handle=? "
                  "WHERE id=?", (json.dumps(h), res["attempt"]))
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and any("missing_start_record" in r for r in out["reasons"]), out
    assert env.calls("worker-start") == [] and env.attempt(res["run"])["phase"] == "quarantined"
    assert OrcaBackend(env.store, env.home).pending()[0]["phase"] == "quarantined"


def test_a_base_revision_starter_that_may_still_run_is_left_alone(env, monkeypatch):
    res = reserved(env)
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET phase='starting' WHERE id=?", (res["attempt"],))
    monkeypatch.setattr(procs, "liveness", lambda pid, start: "unknown")
    assert env.collect(res["run"]) == {"result": "locked"}
    assert OrcaBackend(env.store, env.home).cancel_run(res["run"]).startswith("start_in_flight")


def test_a_base_revision_database_opens_and_its_starting_attempt_is_recovered(tmp_path, fake_bin, monkeypatch):
    """A database made with the base revision's schema (no start records, claims, observations or quarantines):
    opening it adds the new tables, and its `starting` attempt is quarantined rather than stranded."""
    root = tmp_path / "base home"
    root.mkdir()
    db = sqlite3.connect(root / "malaclaw.db")
    db.executescript((Path(__file__).parent / "fixtures" / "store-base-schema.sql").read_text())
    t = time.time()
    handle = {**BASE_ATTEMPT_HANDLE, "run_id": "run-base", "attempt_id": "att-base",
              "job": {"orca": {"run": "run_fake01", "worktree": "path:/nowhere", "agent": "claude"}}}
    db.execute("INSERT INTO runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status, created_at,"
               " updated_at, current_fence) VALUES('run-base','t','j','i','s','{}','running',?,?,1)", (t, t))
    db.execute("INSERT INTO attempts(id, run_id, seq, fence, phase, reserved_at, updated_at, backend,"
               " backend_handle, sup_pid, sup_start) VALUES('att-base','run-base',1,1,'starting',?,?,'orca',?,?,"
               "'no longer running')", (t, t, json.dumps(handle), os.getpid()))
    db.commit()
    db.close()
    monkeypatch.setenv("MALACLAW_HOME", str(root))
    from malaclaw.home import get_home

    home = get_home()
    store = Store(home)
    monkeypatch.setattr(sweep, "default_scanner", lambda: OrcaStateScanner(Path(os.environ["FAKE_ORCA_STATE"])))
    out = OrcaBackend(store, home).collect_run("run-base")
    assert out["result"] == "quarantined" and any("missing_start_record" in r for r in out["reasons"]), out
    with store.read() as c:
        assert orca_backend.live_attempts(c) == 1  # it holds the slot until settled
