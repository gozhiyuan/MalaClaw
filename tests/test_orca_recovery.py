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
from fakes.fake_scan import OrcaStateScanner, lstart, proc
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


def rows(env, run):
    with env.store.read() as c:
        return [dict(r) for r in c.execute("SELECT kind, attempt_id FROM artifacts WHERE run_id=?", (run,))]


def test_a_gap_between_the_final_rows_and_the_disposition_commits_neither(env, monkeypatch):
    """The output rows and the attempt's end commit together: a gap that lands after the last artifact row is
    written, and before the attempt is ended, leaves no row, no complete status and no seed."""
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    real = OrcaBackend._finalize

    def gap_before_the_end(self, h, **kw):
        fin = real(self, h, **kw)

        def wrapped(c, outcome, run_status):
            assert {r["kind"] for r in c.execute("SELECT kind FROM artifacts")} >= {"validation", "complete"}
            rec = sweep.Record.load(c, h.attempt_id)  # the watcher's poll lands here
            rec.gap("missed_poll: 9.0s since the last poll (limit 2.0s)")
            rec.save(c)
            fin(c, outcome, run_status)
        return wrapped

    monkeypatch.setattr(OrcaBackend, "_finalize", gap_before_the_end)
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and out["class"] == "observation_gap", out
    assert any(r.startswith("observation_changed") for r in out["reasons"]), out
    run = env.store.get_run(res["run"])
    assert rows(env, res["run"]) == [] and run["artifact_status"] == "none"
    assert (run["exec_status"], run["reason"]) == ("blocked", "quarantined")
    # Once settled, the resume seeds nothing from the quarantined attempt.
    att = env.attempt(res["run"])["id"]
    q = quarantine.get(env.store, att)
    quarantine.settle(env.store, att, confirm=att, operator="operator", approval_ref="approval-0002",
                      evidence_sha256=q["evidence_sha256"], fence=q["fence"], reason="restarted",
                      scanner=env.scanner, booted_at=lambda: q["created_at"] + 1)
    seeds, real_prepare = [], orca_backend.prepare_workdir

    def recording(*a, **kw):
        seeds.append(kw.get("seed_dir"))
        return real_prepare(*a, **kw)

    monkeypatch.setattr(orca_backend, "prepare_workdir", recording)
    nxt = env.resume(res["run"])
    assert nxt["result"] == "running" and seeds == [None]


@pytest.mark.parametrize("still_alive", [True, False])
def test_a_survivor_a_late_poll_records_without_a_gap_refuses_the_commit(env, monkeypatch, still_alive):
    """After the clean inventory, while validation runs, the watcher sees a new process in the agent's recorded
    session and records it as owned. That poll adds no gap. The commit must still refuse: the fresh inventory
    before it sees the survivor alive, or the owned state no longer matches what the clean inventory saw."""
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    real = orca_backend.accept
    stage = Path(env.handle(res["run"])["stage"])

    def survivor_appears_during_validation(*a, **kw):
        with env.store.read() as c:
            sid = sweep.Record.load(c, res["attempt"]).root["sids"][0]
        env.scanner.procs[7301] = proc(7301, 1, start=lstart(time.time() + 1), sid=sid, pgid=7301)
        assert sweep.poll(env.store, res["attempt"], env.scanner, stage) == []  # owned, and no gap
        if not still_alive:
            del env.scanner.procs[7301]  # gone again before the commit
        return real(*a, **kw)

    monkeypatch.setattr(orca_backend, "accept", survivor_appears_during_validation)
    out = env.collect(res["run"])
    assert out["result"] == "quarantined", out
    assert out["class"] == ("known_survivor" if still_alive else "observation_gap"), out
    assert rows(env, res["run"]) == [] and env.store.get_run(res["run"])["artifact_status"] == "none"
    assert env.attempt(res["run"])["phase"] == "quarantined"
    with env.store.read() as c:
        assert orca_backend.live_attempts(c) == 1  # the slot stays held


def test_a_process_recorded_after_the_clean_scan_never_becomes_its_baseline(env, monkeypatch):
    """The clean inventory scans one record. A watcher poll records a new owned process right after that scan,
    before anything else reads the observation, and the process exits before the check ahead of the commit. The
    baseline is the record the clean scan used, so the commit still refuses."""
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    real = sweep.inventory
    stage = Path(env.handle(res["run"])["stage"])
    calls = []

    def poll_lands_after_the_first_scan(*a, **kw):
        inv = real(*a, **kw)
        calls.append(inv.cls)
        if len(calls) == 1:
            assert inv.cls is None  # clean
            with env.store.read() as c:
                sid = sweep.Record.load(c, res["attempt"]).root["sids"][0]
            env.scanner.procs[7303] = proc(7303, 1, start=lstart(time.time() + 1), sid=sid, pgid=7303)
            assert sweep.poll(env.store, res["attempt"], env.scanner, stage) == []  # recorded, no gap
            del env.scanner.procs[7303]  # and gone before the check ahead of the commit
        return inv

    monkeypatch.setattr(sweep, "inventory", poll_lands_after_the_first_scan)
    out = env.collect(res["run"])
    assert calls == [None, None]  # both scans were clean
    assert out["result"] == "quarantined" and out["class"] == "observation_gap", out
    assert rows(env, res["run"]) == [] and env.attempt(res["run"])["phase"] == "quarantined"


def test_an_end_without_output_is_bound_to_the_clean_inventory_too(env, monkeypatch):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    stage = Path(env.handle(res["run"])["stage"])

    def unsafe_after_a_survivor_was_recorded(self, h, spec):
        with env.store.read() as c:
            sid = sweep.Record.load(c, h.attempt_id).root["sids"][0]
        env.scanner.procs[7302] = proc(7302, 1, start=lstart(time.time() + 1), sid=sid, pgid=7302)
        sweep.poll(env.store, h.attempt_id, env.scanner, stage)
        del env.scanner.procs[7302]
        raise artifacts.UnsafeArtifact("a symlink in out/")

    monkeypatch.setattr(OrcaBackend, "_stage_copy", unsafe_after_a_survivor_was_recorded)
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and out["class"] == "observation_gap", out
    assert env.attempt(res["run"])["phase"] == "quarantined"


def test_a_watcher_poll_after_the_final_commit_never_reopens_the_ended_attempt(env):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    assert env.collect(res["run"])["result"] == "completed"
    with env.store.read() as c:
        before = sweep.version(c, res["attempt"])

    class Failing(OrcaStateScanner):
        def processes(self):
            raise sweep.ScanError("ps: operation not permitted")

    sweep.poll(env.store, res["attempt"], Failing(env.state_path), Path(env.handle(res["run"])["stage"]))
    with env.store.read() as c:
        assert sweep.version(c, res["attempt"]) == before and sweep.gaps(c, res["attempt"]) == []
    assert env.attempt(res["run"])["phase"] == "ended"
    assert env.store.get_run(res["run"])["artifact_status"] == "complete"
    assert {r["kind"] for r in rows(env, res["run"])} == {"validation", "complete"}


def test_artifacts_of_an_attempt_that_was_ever_quarantined_are_never_a_seed_or_reused(env, tmp_path):
    """A row an earlier version left for a quarantined attempt stays listed but is never eligible. A clean retry
    that publishes the identical bytes records its own publication, so the blob is eligible through the retry,
    while the quarantined attempt's publication still never counts."""
    res = env.start()
    a = env.attempt(res["run"])
    src = tmp_path / "left"
    (src / "bundle").mkdir(parents=True)
    (src / "bundle" / "s.txt").write_text("final")
    sha = artifacts.publish(env.store, env.home, res["run"], a["id"], src, "complete", fence=a["fence"])
    with env.store.tx() as c:
        c.execute("DELETE FROM artifact_provenance")  # as recorded by an earlier version: the row only
        quarantine.put(env.store, c, a["id"], "known_survivor", ["survivor: pid 7001 (process_group)"], {})
        c.execute("UPDATE quarantines SET cleared_at=? WHERE attempt_id=?", (time.time(), a["id"]))  # settled
        c.execute("UPDATE attempts SET phase='ended' WHERE id=?", (a["id"],))
        env.store.set_run(c, res["run"], exec_status="interrupted", reason="quarantine_settled",
                          artifact_status="none")
    fake_orca.update(env.state_path, lambda s: s["dispatches"][-1].update(liveness="exited"))
    assert artifacts.latest(env.store, res["run"], ("partial", "rejected", "complete")) is None
    status = __import__("malaclaw.jobs", fromlist=["status"]).status(env.store, env.home, res["run"])
    assert [(x["eligible"], x["from_quarantined"]) for x in status["artifacts"]] == [(False, True)]

    retry = env.resume(res["run"])  # a clean retry, which produces the identical bytes
    assert retry["result"] == "running"
    fake_orca.report(env.state_path, retry["dispatch"], files={"bundle/s.txt": "final"})
    assert env.collect(res["run"])["result"] == "completed"
    assert env.store.get_run(res["run"])["artifact_status"] == "complete"
    assert artifacts.latest(env.store, res["run"], ("complete",)) == sha  # eligible through the retry
    with env.store.read() as c:
        listed = {x["kind"]: x for x in artifacts.listing(c, res["run"])}
        prov = [dict(r) for r in c.execute("SELECT attempt_id FROM artifact_provenance WHERE sha256=? AND "
                                           "kind='complete'", (sha,))]
    assert listed["complete"]["attempt_id"] == a["id"]  # the stored row still names its first publisher
    assert listed["complete"]["eligible"] and listed["complete"]["published_by"] == [a["id"], retry["attempt"]]
    assert prov == [{"attempt_id": retry["attempt"]}]  # the quarantined publication is not credited to the retry


# -- cancel against a concurrent adoption ---------------------------------------------------------------------------

def unconfirmed(env):
    """A started attempt rewound to `dispatching` with no dispatch adopted and a starter that is gone."""
    res = env.start()
    h = orca_backend.Handle.from_json(env.attempt(res["run"])["backend_handle"])
    adopted = h.to_json()
    h.dispatch_id = None
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET phase='dispatching', backend_handle=?, sup_start='no longer running' "
                  "WHERE id=?", (h.to_json(), res["attempt"]))
    return res, adopted


def test_cancel_never_writes_back_over_an_adoption_that_won_after_its_read(env, monkeypatch):
    res, adopted = unconfirmed(env)
    real = env.store.live_attempt

    def read_then_reconcile_adopts(run_id):
        row = real(run_id)  # cancel has read `dispatching` with no dispatch ...
        with env.store.tx() as c:  # ... and reconciliation adopts the dispatch before cancel writes
            c.execute("UPDATE attempts SET phase='running', dispatch='dispatched', backend_handle=? WHERE id=?",
                      (adopted, res["attempt"]))
            env.store.set_run(c, res["run"], exec_status="running", reason=None, next_action=None)
        return row

    monkeypatch.setattr(env.store, "live_attempt", read_then_reconcile_adopts)
    out = OrcaBackend(env.store, env.home).cancel_run(res["run"])
    assert out.startswith("start_in_flight"), out
    a = env.attempt(res["run"])
    assert a["phase"] == "running" and a["backend_handle"] == adopted
    assert env.store.get_run(res["run"])["exec_status"] == "running"
    with env.store.read() as c:
        assert c.execute("SELECT COUNT(*) FROM recovery_claims").fetchone()[0] == 0  # its claim was released


def test_cancel_leaves_an_attempt_another_recovery_holds(env):
    res, _adopted = unconfirmed(env)
    me = os.getpid()
    with env.store.tx() as c:
        c.execute("INSERT INTO recovery_claims VALUES(?,?,?,?,?)",
                  (res["attempt"], "reconcile:held", me, procs.start_time(me), time.time()))
    out = OrcaBackend(env.store, env.home).cancel_run(res["run"])
    assert out.startswith("start_in_flight: another recovery holds"), out
    assert env.attempt(res["run"])["phase"] == "dispatching"


def test_cancel_marks_an_unconfirmed_start_uncertain_when_nothing_raced(env):
    res, _adopted = unconfirmed(env)
    assert OrcaBackend(env.store, env.home).cancel_run(res["run"]) == "uncertain"
    assert env.attempt(res["run"])["phase"] == "uncertain"


# -- the first observation is measured from the send -----------------------------------------------------------------

def lost_reply_recovered_late(env, rewind):
    """The start reply is lost; reconciliation adopts the dispatch two minutes later, with the agent root
    visible. `rewind` sets up what observed the attempt meanwhile."""
    env.script(start="drop")
    res = env.start()
    assert res["result"] == "uncertain"
    t = time.time() - 120
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET started_at=? WHERE id=?", (t, res["attempt"]))
        rewind(c, res["attempt"], t)
    assert env.collect(res["run"]) == {"result": "running"}
    with env.store.read() as c:
        rec = sweep.Record.load(c, res["attempt"])
    assert rec.root["roots"], "the agent root is visible"
    return res, rec


def test_a_first_poll_long_after_the_send_is_a_gap_even_with_the_root_visible(env):
    def never_polled(c, attempt, t):  # the start command died before its first poll, and no watcher ran
        rec = sweep.Record.load(c, attempt)
        rec.root["began_at"], rec.interval = t, 1.0
        rec.first_poll_at = rec.last_poll_at = None
        rec.polls = 0
        rec.save(c)

    res, rec = lost_reply_recovered_late(env, never_polled)
    assert any(g.startswith("late_first_observation") for g in rec.gaps), rec.gaps
    fake_orca.report(env.state_path, env.handle(res["run"])["dispatch_id"], files={"bundle/s.txt": "final"})
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and out["class"] == "observation_gap", out
    assert rows(env, res["run"]) == []


def test_an_attempt_observed_only_from_its_adoption_is_a_gap(env, monkeypatch):
    def unobserved(c, attempt, t):  # recorded by an earlier version: no observation before the send
        c.execute("DELETE FROM observations WHERE attempt_id=?", (attempt,))

    monkeypatch.setenv("MALACLAW_OBSERVE_INTERVAL", "1")
    _res, rec = lost_reply_recovered_late(env, unobserved)
    assert any(g.startswith("late_first_observation: observation began at adoption") for g in rec.gaps), rec.gaps


def test_a_watcher_that_kept_polling_since_the_send_covers_a_late_recovery(env):
    def watched(c, attempt, t):  # the detached watcher kept polling while the reply was lost
        rec = sweep.Record.load(c, attempt)
        rec.root["began_at"] = t
        rec.save(c)

    _res, rec = lost_reply_recovered_late(env, watched)
    assert rec.gaps == [] and rec.polls >= 2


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


# -- the pre-reply buffer is kept only until the attempt is linked, quarantined or ended ------------------------------

def unrelated_process(env, pid=7401):
    """Another process of the same user that starts while worker-start is in flight."""
    env.scanner.procs[pid] = proc(pid, 1, start=lstart(time.time() + 1), tty="", sid=pid, pgid=pid)
    env.scanner.markers[pid] = sweep.MarkerRead(True, "term_someone_else")


def root_json(env, attempt):
    with env.store.read() as c:
        return json.loads(c.execute("SELECT root_json FROM observations WHERE attempt_id=?",
                                    (attempt,)).fetchone()[0])


@pytest.mark.parametrize("ending", ["refused", "quarantined"])
def test_a_start_that_never_attaches_keeps_nothing_of_unrelated_processes(env, ending):
    unrelated_process(env)
    if ending == "refused":
        env.script(start="refuse", refuse_code="task_not_startable")
    else:
        env.script(start="drop")
    res = env.start()
    if ending == "quarantined":
        assert res["result"] == "uncertain"
        assert "7401|" in json.dumps(root_json(env, res["attempt"])["pending"])  # buffered while in flight
        env.script(hide_from=len(env.state()["dispatches"]) - 1)  # reconciliation finds no dispatch
        assert env.collect(res["run"])["result"] == "quarantined"
    a = env.attempt(res["run"])
    assert a["phase"] == ("ended" if ending == "refused" else "quarantined"), a["phase"]
    root = root_json(env, res["attempt"])
    assert "pending" not in root and "7401" not in json.dumps(root)


def test_an_attached_attempt_keeps_only_what_links_to_its_root(env):
    unrelated_process(env)
    res = env.start()
    root = root_json(env, res["attempt"])
    assert root["roots"] and "pending" not in root and "7401" not in json.dumps(root)


def test_collection_between_adoption_and_attachment_sees_an_attached_observation(env, monkeypatch):
    """Running and the attachment of the terminal handle are one transition: a collect that runs while the
    adoption is fetching the terminal receipt sees the attempt still unconfirmed, never running and unattached."""
    env.script(start="drop")
    res = env.start()
    assert res["result"] == "uncertain"
    real = OrcaBackend._receipt_terminal
    seen = []

    def collect_meanwhile(self, h, reply):
        seen.append(env.attempt(res["run"])["phase"])
        seen.append(env.collect(res["run"])["result"])  # a second collect, while the adoption is in flight
        return real(self, h, reply)

    monkeypatch.setattr(OrcaBackend, "_receipt_terminal", collect_meanwhile)
    assert env.collect(res["run"]) == {"result": "running"}
    assert seen == ["uncertain", "locked"], seen  # unconfirmed, and the recovery claim keeps the reader out
    root = root_json(env, res["attempt"])
    assert root["dispatch"] and root["terminal"] and root["roots"]
    with env.store.read() as c:
        assert sweep.gaps(c, res["attempt"]) == []
    assert env.attempt(res["run"])["phase"] == "running"


def test_a_late_attachment_never_changes_a_closed_observation(env):
    env.script(start="drop")
    res = env.start()
    with env.store.tx() as c:
        quarantine.put(env.store, c, res["attempt"], "observation_gap", ["concurrent: quarantined meanwhile"], {})
        before = sweep.version(c, res["attempt"])
        sweep.attach_in(c, res["attempt"], "ctx_late", "term_late", time.time(), 1.0)
        assert sweep.version(c, res["attempt"]) == before


def test_quarantine_evidence_never_keeps_the_buffer_even_when_the_root_never_linked(env):
    """The handle is attached but no process ever carries its marker, so the buffer is still held when the
    inventory quarantines. Neither the quarantine record (including evidence kept from before) nor the
    observation keeps what it held about unrelated processes."""
    unrelated_process(env)
    env.script(no_pid=True)  # the agent is never visible, so the root never links
    res = env.start()
    assert "7401|" in json.dumps(root_json(env, res["attempt"])["pending"])
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and out["class"] == "observation_gap", out
    with env.store.tx() as c:  # more evidence later, merged with the stored record as `previous`
        quarantine.put(env.store, c, res["attempt"], "observation_gap", ["concurrent: more evidence"],
                       {"root": {"pending": {"7402|x": {"marker": None}}}})
    with env.store.read() as c:
        stored = c.execute("SELECT evidence_json FROM quarantines WHERE attempt_id=?",
                           (res["attempt"],)).fetchone()[0]
    assert "pending" not in stored and "7401" not in stored and "7402" not in stored
    assert '"previous"' in stored
    root = root_json(env, res["attempt"])
    assert "pending" not in root and "7401" not in json.dumps(root)


# -- malformed terminal receipts are observation gaps, never errors ------------------------------------------------

@pytest.mark.parametrize("path", ["start", "lost_reply"])
def test_a_structured_terminal_receipt_quarantines_instead_of_stranding_the_attempt(env, path):
    env.script(terminal="structured", **({"start": "drop"} if path == "lost_reply" else {}))
    res = env.start()
    if path == "lost_reply":
        assert res["result"] == "uncertain"
        assert env.collect(res["run"]) == {"result": "running"}  # adopted by dispatch
    a = env.attempt(res["run"])
    assert a["phase"] == "running" and env.handle(res["run"])["dispatch_id"]  # never left dispatching
    with env.store.read() as c:
        gaps = sweep.gaps(c, res["attempt"])
    assert any("not a handle" in g for g in gaps), gaps
    fake_orca.report(env.state_path, env.handle(res["run"])["dispatch_id"], files={"bundle/s.txt": "final"})
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and out["class"] == "observation_gap", out
    assert rows(env, res["run"]) == []


@pytest.mark.parametrize("value", [["term_1"], {"handle": "term_1"}, 7, True, "", "bad handle"])
def test_terminal_receipts_are_checked_before_they_are_compared(value):
    handle, why = orca_backend._terminal({"terminal": {"handle": value}}, None)
    assert handle is None and why == "the receipts name a terminal that is not a handle"
    handle, why = orca_backend._terminal({"terminal": {"handle": "term_1"}}, value)
    assert handle is None and why == "the receipts name a terminal that is not a handle"


@pytest.mark.parametrize("container", ["terminal", "terminalResource"])
@pytest.mark.parametrize("path", ["start", "lost_reply"])
def test_a_malformed_receipt_container_is_a_gap_even_when_other_fields_name_a_valid_handle(env, path, container):
    env.script(terminal_container=container, **({"start": "drop"} if path == "lost_reply" else {}))
    res = env.start()
    if path == "lost_reply":
        assert res["result"] == "uncertain"
        assert env.collect(res["run"]) == {"result": "running"}
    assert env.attempt(res["run"])["phase"] == "running"
    with env.store.read() as c:
        gaps = sweep.gaps(c, res["attempt"])
    assert any("not a handle" in g for g in gaps), gaps
    fake_orca.report(env.state_path, env.handle(res["run"])["dispatch_id"], files={"bundle/s.txt": "final"})
    out = env.collect(res["run"])
    assert out["result"] == "quarantined" and out["class"] == "observation_gap", out
    assert rows(env, res["run"]) == []


@pytest.mark.parametrize("full", [
    {"terminal": ["term_1"], "terminalResource": {"terminalHandle": "term_1"}},
    {"terminal": "term_1", "worker": {"agentTerminalHandle": "term_1"}},
    {"terminal": {"handle": "term_1"}, "terminalResource": "term_1"},
    {"terminal": {"handle": "term_1"}, "worker": ["term_1"]},
    ["not", "an", "object"],
])
def test_a_present_container_that_is_not_an_object_is_malformed_not_absent(full):
    assert orca_backend._terminal(full, "term_1") == (None, "the receipts name a terminal that is not a handle")


def test_absent_containers_are_absent_not_malformed():
    assert orca_backend._terminal({"terminal": {"handle": "term_1"}}, "term_1") == ("term_1", None)
    assert orca_backend._terminal({"terminal": None, "worker": {}}, "term_1") == ("term_1", None)
