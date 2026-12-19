"""Orca attempts end in a complete inventory: survivors and observation gaps quarantine, persist and hold capacity;
settlement needs a fresh clean inventory and a matching approval. Mocked process snapshots, handle listings and
fake Orca receipts throughout; nothing is ever signalled and no attempt is ever launched twice."""

import json
import os
import signal
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from fakes import fake_orca
from fakes.fake_scan import OrcaStateScanner, lstart, proc
from malaclaw import artifacts, cli, quarantine, sweep
from malaclaw.backends import orca as orca_backend
from malaclaw.backends.orca import OrcaBackend, Refused
from malaclaw.jobs import AlreadyActive
from malaclaw.store import Store
from malaclaw.sweep import OpenHandle
from test_orca_backend import Env


@pytest.fixture
def signals(monkeypatch):
    """Every signal any code in this process tries to send, with the function that sent it. The only sender
    allowed is acceptance stopping its own validator's process group; nothing may signal a worker."""
    sent = []

    def record(name, args):
        caller = sys._getframe(2).f_code
        sent.append({"call": name, "args": args, "file": Path(caller.co_filename).name, "func": caller.co_name})

    for mod, name in ((os, "kill"), (os, "killpg"), (signal, "pthread_kill")):
        monkeypatch.setattr(mod, name, lambda *a, _n=name: record(_n, a))
    for name in ("send_signal", "terminate", "kill"):
        monkeypatch.setattr(subprocess.Popen, name, lambda self, *a, _n=name: record(_n, (self.pid, *a)))
    return sent


@pytest.fixture
def env(home, store, tmp_path, fake_bin, monkeypatch, signals):
    scanner = OrcaStateScanner(Path(os.environ["FAKE_ORCA_STATE"]))
    monkeypatch.setattr(sweep, "default_scanner", lambda: scanner)
    monkeypatch.setattr(sweep, "spawn_watcher", lambda home_, attempt: None)
    monkeypatch.setenv("MALACLAW_OBSERVE_INTERVAL", "3600")
    e = Env(home, store, tmp_path)
    e.scanner, e.signals = scanner, signals
    yield e
    workers = {d.get("agentPid") for d in e.state()["dispatches"]} | set(scanner.procs) | {1}
    others = [s for s in signals if (s["file"], s["func"]) != ("accept.py", "run_check")]
    assert others == [], f"signals were sent: {others}"
    assert not any(s["args"][0] in workers for s in signals), signals
    assert len(e.fresh_starts()) == len({c[c.index("--retry-request") + 1] for c in e.calls("worker-start")})


def now() -> str:
    return lstart(time.time() + 1)  # a worker's descendants start after the attempt began


def agent_pid(env, dispatch):
    return next(d for d in env.state()["dispatches"] if d["dispatchId"] == dispatch)["agentPid"]


def with_survivor(env, pid=7001):
    """Start, let the agent spawn a background child that the collect poll records, then report done."""
    res = env.start()
    started = now()
    env.scanner.procs[pid] = proc(pid, agent_pid(env, res["dispatch"]), start=started)
    assert env.collect(res["run"]) == {"result": "running"}  # this poll records the child
    env.scanner.procs[pid] = proc(pid, 1, start=started)  # reparented once the agent exits
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    return res


def settle_args(env, attempt, **over):
    q = quarantine.get(env.store, attempt)
    args = {"confirm": attempt, "operator": "operator", "approval_ref": "approval-0001",
            "evidence_sha256": q["evidence_sha256"], "fence": q["fence"], "reason": "survivor gone",
            "scanner": env.scanner, **over}
    return args


def test_detached_survivor_quarantines_and_nothing_is_collected(env):
    res = with_survivor(env)
    got = env.collect(res["run"])
    assert got["result"] == "quarantined" and got["class"] == "known_survivor"
    a, r = env.attempt(res["run"]), env.store.get_run(res["run"])
    assert a["phase"] == "quarantined" and (r["exec_status"], r["reason"]) == ("blocked", "quarantined")
    assert artifacts.latest(env.store, res["run"], ("complete", "partial", "rejected", "validation")) is None
    assert not list(env.home.tmp.glob("accept-*"))  # the folder was never staged or validated
    assert env.collect(res["run"])["result"] == "quarantined"
    with pytest.raises(AlreadyActive):
        env.resume(res["run"])
    q = quarantine.get(env.store, a["id"])
    assert q["evidence"]["survivors"] == [{"pid": 7001, "start": env.scanner.procs[7001].start, "via": "process_group"}] and q["containment"] == "unverified"


@pytest.mark.parametrize("ending", ["cancel", "deadline", "quota"])
def test_survivors_quarantine_after_every_kind_of_ending(env, ending):
    res = env.start()
    env.scanner.procs[7002] = proc(7002, agent_pid(env, res["dispatch"]), start=now())
    assert env.collect(res["run"]) == {"result": "running"}
    if ending == "cancel":
        assert OrcaBackend(env.store, env.home).cancel_run(res["run"]) == "quarantined"
    elif ending == "deadline":
        with env.store.tx() as c:
            c.execute("UPDATE attempts SET deadline_at=?", (time.time() - 1,))
        assert env.collect(res["run"])["result"] == "quarantined"
    else:
        env.script(show={res["dispatch"]: str(Path(__file__).parent / "fixtures" / "orca" /
                                              "worker-show-orca-continues.json")})
        assert env.collect(res["run"])["result"] == "quarantined"
    assert env.calls("worker-stop")  # stopping only ever goes through Orca
    assert artifacts.latest(env.store, res["run"], ("partial",)) is None


def test_stale_writer_holding_a_handle_quarantines(env):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    held = Path(env.handle(res["run"])["stage"]) / "out" / "bundle" / "s.txt"
    st = held.stat()
    env.scanner.procs[7100] = proc(7100)
    env.scanner.handle_rows = [OpenHandle(7100, "4", st.st_dev, st.st_ino, str(held), "w")]
    got = env.collect(res["run"])
    assert got["result"] == "quarantined" and got["class"] == "known_survivor"


def test_missing_provenance_quarantines_even_when_nothing_is_seen(env):
    env.script(no_pid=True)
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    got = env.collect(res["run"])
    assert got["result"] == "quarantined" and got["class"] == "observation_gap"
    assert any("missing_provenance" in r for r in got["reasons"])


def test_missed_poll_quarantines_as_a_gap(env):
    res = env.start()
    with env.store.tx() as c:
        c.execute("UPDATE observations SET interval=5, last_poll_at=?", (time.time() - 60,))
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    got = env.collect(res["run"])
    assert got["result"] == "quarantined" and any(r.startswith("missed_poll") for r in got["reasons"])


def test_partial_scan_at_the_end_quarantines(env):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    env.scanner.fail_handles = "lsof: WARNING: can't stat() smbfs file system"
    assert env.collect(res["run"])["class"] == "observation_gap"


def test_quarantine_persists_across_a_restart_and_holds_its_slot(env):
    res = with_survivor(env)
    assert env.collect(res["run"])["result"] == "quarantined"
    restarted = Store(env.home)  # a new process: only the store carries state
    assert restarted.get_attempt(env.attempt(res["run"])["id"])["phase"] == "quarantined"
    assert [q["attempt_id"] for q in quarantine.active(restarted)] == [env.attempt(res["run"])["id"]]
    other = env.job()
    other["spec"]["inputs"] = {"topic": "another run"}
    with pytest.raises(Refused, match="live or quarantined"):
        orca_backend.start_job(restarted, env.home, other, env.tmp)
    assert len(env.calls("worker-start")) == 1


def test_one_live_attempt_across_runs(env):
    env.start()
    other = env.job()
    other["spec"]["inputs"] = {"topic": "another run"}
    with pytest.raises(Refused, match="at most 1"):
        orca_backend.start_job(env.store, env.home, other, env.tmp)
    assert len(env.calls("task-create")) == 1


def test_quarantined_attempts_count_against_the_worker_cap(env, monkeypatch):
    res = with_survivor(env)
    env.collect(res["run"])
    monkeypatch.setattr(orca_backend, "LIVE_ATTEMPT_LIMIT", 5)  # isolate the cap from the live limit
    other = env.job(cap=1)
    other["spec"]["inputs"] = {"topic": "another run"}
    with pytest.raises(Refused, match="1 quarantined attempts, at or above the cap of 1"):
        orca_backend.start_job(env.store, env.home, other, env.tmp)


def test_known_survivor_settles_only_after_a_clean_inventory_and_releases_the_slot(env, capsys):
    res = with_survivor(env)
    env.collect(res["run"])
    att = env.attempt(res["run"])["id"]
    with pytest.raises(quarantine.SettlementRefused, match="not clean"):
        quarantine.settle(env.store, att, **settle_args(env, att))
    assert quarantine.settlements(env.store) == [] and env.attempt(res["run"])["phase"] == "quarantined"
    del env.scanner.procs[7001]  # the survivor is gone
    q = quarantine.get(env.store, att)
    assert cli.main(["quarantine", "settle", att, "--approval", "approval-0001", "--evidence",
                     q["evidence_sha256"], "--fence", str(q["fence"]), "--operator", "operator", "--reason",
                     "survivor gone", "--confirm", att]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["result"] == "settled" and out["containment"] == "unverified"
    rows = quarantine.settlements(env.store, att)
    assert len(rows) == 1 and rows[0]["approval_ref"] == "approval-0001"
    assert rows[0]["evidence_sha256"] == q["evidence_sha256"] and rows[0]["fence"] == q["fence"]
    assert env.attempt(res["run"])["phase"] == "ended"
    # The slot is free again, and the resume gets a new folder.
    old = Path(env.handle(res["run"])["stage"])
    nxt = env.resume(res["run"])
    assert nxt["result"] == "running" and Path(env.handle(res["run"])["stage"]) != old


def test_observation_gap_is_never_cleared_by_a_later_empty_scan(env):
    env.script(no_pid=True)
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    env.collect(res["run"])
    att = env.attempt(res["run"])["id"]
    q = quarantine.get(env.store, att)
    for _ in range(3):  # however clean the machine looks now
        with pytest.raises(quarantine.SettlementRefused, match="a later scan cannot clear it"):
            quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: q["created_at"] - 3600))
    with pytest.raises(quarantine.SettlementRefused, match="boot time could not be read"):
        quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: None))
    res2 = quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: q["created_at"] + 1))
    assert res2["class"] == "observation_gap" and env.attempt(res["run"])["phase"] == "ended"


@pytest.mark.parametrize("over,match", [
    ({"confirm": "att-wrong"}, "confirmation does not match"),
    ({"approval_ref": "  "}, "approval reference"),
    ({"evidence_sha256": "0" * 64}, "stale approval: the quarantine evidence"),
    ({"fence": 99}, "stale approval: the run's fence"),
])
def test_stale_or_unauthorized_settlement_is_refused(env, over, match):
    res = with_survivor(env)
    env.collect(res["run"])
    att = env.attempt(res["run"])["id"]
    del env.scanner.procs[7001]
    with pytest.raises(quarantine.SettlementRefused, match=match):
        quarantine.settle(env.store, att, **settle_args(env, att, **over))
    assert quarantine.settlements(env.store) == [] and env.attempt(res["run"])["phase"] == "quarantined"


def test_settlement_refused_when_the_quarantine_changes_during_its_inventory(env):
    res = with_survivor(env)
    env.collect(res["run"])
    att = env.attempt(res["run"])["id"]
    del env.scanner.procs[7001]
    args = settle_args(env, att)
    real = env.scanner.handles

    def handles_and_new_evidence():
        with env.store.tx() as c:  # a concurrent recovery records more evidence meanwhile
            quarantine.put(env.store, c, att, "observation_gap", ["concurrent: new evidence"], {})
        return real()

    env.scanner.handles = handles_and_new_evidence
    with pytest.raises(quarantine.SettlementRefused, match="changed while the inventory was taken"):
        quarantine.settle(env.store, att, **args)
    assert quarantine.settlements(env.store) == []
    assert quarantine.get(env.store, att)["class"] == "observation_gap"


def test_concurrent_settlements_record_once(env):
    res = with_survivor(env)
    env.collect(res["run"])
    att = env.attempt(res["run"])["id"]
    del env.scanner.procs[7001]
    args, results = settle_args(env, att), []

    def go():
        try:
            results.append(quarantine.settle(env.store, att, **args)["result"])
        except quarantine.SettlementRefused as e:
            results.append(str(e))

    threads = [threading.Thread(target=go) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert results.count("settled") == 1 and len(quarantine.settlements(env.store)) == 1


def test_settlement_audit_trail_is_append_only_for_the_application(env):
    res = with_survivor(env)
    env.collect(res["run"])
    att = env.attempt(res["run"])["id"]
    del env.scanner.procs[7001]
    quarantine.settle(env.store, att, **settle_args(env, att))
    for stmt in ("UPDATE settlements SET operator='x'", "DELETE FROM settlements"):
        with pytest.raises(sqlite3.IntegrityError, match="append-only"):
            with env.store.tx() as c:
                c.execute(stmt)


def test_concurrent_recovery_has_one_owner_and_one_launch(env, monkeypatch):
    env.script(start="drop")
    run = env.start()["run"]
    gate, results = threading.Barrier(2, timeout=10), []
    real = OrcaBackend.inventory

    def slow_inventory(self, orca_run):
        try:
            gate.wait()  # the first reconciler holds the claim while the second arrives
        except threading.BrokenBarrierError:
            pass
        return real(self, orca_run)

    monkeypatch.setattr(OrcaBackend, "inventory", slow_inventory)
    att = env.attempt(run)["id"]

    def go():
        results.append(OrcaBackend(env.store, env.home).reconcile(att))
        try:
            gate.wait()
        except threading.BrokenBarrierError:
            pass

    threads = [threading.Thread(target=go) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(results) == ["adopted", "locked"]
    assert len(env.calls("worker-start")) == 1 and env.attempt(run)["phase"] == "running"


def test_a_reader_leaves_a_live_owners_claim_alone(env):
    env.script(start="drop")
    run = env.start()["run"]
    att = env.attempt(run)["id"]
    owner = os.getppid()  # a live process that is not this one
    from malaclaw import procs

    with env.store.tx() as c:
        c.execute("INSERT OR REPLACE INTO recovery_claims VALUES(?,?,?,?,?)",
                  (att, "reconcile:other", owner, procs.start_time(owner), time.time()))
    before = (env.attempt(run), env.handle(run))
    assert OrcaBackend(env.store, env.home).reconcile(att) == "locked"
    assert (env.attempt(run), env.handle(run)) == before
    assert len(env.calls("worker-start")) == 1 and env.calls("worker-show") == []


def test_cross_run_capacity_after_a_restart_with_a_running_attempt(env):
    env.start()
    other = env.job()
    other["spec"]["inputs"] = {"topic": "another run"}
    with pytest.raises(Refused, match="live or quarantined"):
        orca_backend.start_job(Store(env.home), env.home, other, env.tmp)


def test_quarantine_cli_lists_and_shows(env, capsys):
    res = with_survivor(env)
    env.collect(res["run"])
    att = env.attempt(res["run"])["id"]
    capsys.readouterr()
    assert cli.main(["quarantine", "list"]) == 0
    assert att in capsys.readouterr().out
    assert cli.main(["quarantine", "show", att]) == 0
    shown = json.loads(capsys.readouterr().out)
    assert shown["class"] == "known_survivor" and shown["containment"] == "unverified"
    assert cli.main(["status", res["run"]]) == 0
    assert "containment: unverified" in capsys.readouterr().out


def test_publish_is_refused_for_a_quarantined_attempt(env, tmp_path):
    res = with_survivor(env)
    env.collect(res["run"])
    a = env.attempt(res["run"])
    src = tmp_path / "src"
    src.mkdir()
    (src / "f.txt").write_text("x")
    with pytest.raises(artifacts.StaleFence):
        artifacts.publish(env.store, env.home, res["run"], a["id"], src, "partial", fence=a["fence"])


def test_validation_runs_on_the_bound_staged_copy(env, monkeypatch):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final"})
    live = Path(env.handle(res["run"])["stage"]) / "out" / "bundle" / "s.txt"
    from malaclaw import accept as accept_mod

    real = accept_mod.evaluate

    def evaluate_then_tamper(*a, **kw):
        live.write_text("written after the copy was taken")  # a writer racing the copied snapshot
        return real(*a, **kw)

    monkeypatch.setattr(accept_mod, "evaluate", evaluate_then_tamper)
    assert env.collect(res["run"])["result"] == "completed"
    sha = artifacts.latest(env.store, res["run"], ("complete",))
    assert (artifacts.artifact_path(env.home, sha) / "bundle" / "s.txt").read_text() == "final"
    v = artifacts.latest(env.store, res["run"], ("validation",))
    binding = json.loads((artifacts.artifact_path(env.home, v) / "binding.json").read_text())
    h = env.handle(res["run"])
    assert binding["attempt_id"] == res["attempt"] and binding["dispatch_id"] == h["dispatch_id"]
    assert binding["request_id"] == h["request_id"] and binding["fence"] == env.attempt(res["run"])["fence"]
    assert binding["out_manifest_sha256"] == sha
    verdict = json.loads((artifacts.artifact_path(env.home, v) / "verdict.json").read_text())
    assert verdict["containment"] == "unverified"


def test_undeclared_file_in_out_is_unsafe(env):
    res = env.start()
    fake_orca.report(env.state_path, res["dispatch"], files={"bundle/s.txt": "final", "extra.txt": "?"})
    assert env.collect(res["run"])["result"] == "unsafe_output"


def test_a_gap_a_complete_rescan_answers_settles_without_a_restart(env):
    """Orca could not confirm the stop: once a complete re-scan by every signal finds nothing, the approved
    settlement needs no restart. Gaps that mean something ran unobserved still do (see above)."""
    res = env.start()
    env.script(stop="unknown")
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET deadline_at=?", (time.time() - 1,))
    got = env.collect(res["run"])
    assert got["result"] == "quarantined" and got["class"] == "observation_gap"
    att = env.attempt(res["run"])["id"]
    q = quarantine.get(env.store, att)
    assert all(r.startswith("stop_unconfirmed") for r in q["reasons"]), q["reasons"]
    with pytest.raises(quarantine.SettlementRefused, match="not clean"):  # the agent still runs
        quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: q["created_at"] - 3600))
    fake_orca.update(env.state_path, lambda s: s["dispatches"][-1].update(liveness="exited"))
    done = quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: q["created_at"] - 3600))
    assert done["result"] == "settled" and env.attempt(res["run"])["phase"] == "ended"


def test_an_earlier_observation_gap_keeps_the_restart_requirement_behind_a_rescan_answerable_reason(env):
    """The quarantine names only an unconfirmed stop, but the watcher had missed a poll earlier: that gap still
    needs a restart."""
    res = env.start()
    with env.store.tx() as c:
        rec = sweep.Record.load(c, res["attempt"])
        rec.gap("missed_poll: 9.0s since the last poll (limit 2.0s)")
        rec.save(c)
    env.script(stop="unknown")
    with env.store.tx() as c:
        c.execute("UPDATE attempts SET deadline_at=?", (time.time() - 1,))
    env.collect(res["run"])
    att = env.attempt(res["run"])["id"]
    q = quarantine.get(env.store, att)
    assert all(r.startswith("stop_unconfirmed") for r in q["reasons"]), q["reasons"]
    fake_orca.update(env.state_path, lambda s: s["dispatches"][-1].update(liveness="exited"))
    with pytest.raises(quarantine.SettlementRefused, match="a later scan cannot clear it"):
        quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: q["created_at"] - 3600))
    assert quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: q["created_at"] + 1))


def survivor_quarantine(env):
    res = with_survivor(env)
    got = env.collect(res["run"])
    assert got["class"] == "known_survivor", got
    del env.scanner.procs[7001]  # the survivor is gone
    return res, env.attempt(res["run"])["id"]


def record_gap(env, att, why="missed_poll: 9.0s since the last poll (limit 2.0s)"):
    with env.store.tx() as c:
        rec = sweep.Record.load(c, att)
        rec.gap(why)
        rec.save(c)


def test_a_gap_on_a_survivor_quarantine_needs_a_restart_whatever_class_was_saved(env):
    """The class is derived from every piece of gap evidence at settlement, not from the class saved with the
    quarantine: a gap the observation holds (recorded before a version that closed the observation) counts."""
    res, att = survivor_quarantine(env)
    record_gap(env, att)
    q = quarantine.get(env.store, att)
    assert q["class"] == "known_survivor"
    with pytest.raises(quarantine.SettlementRefused, match="a later scan cannot clear it"):
        quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: q["created_at"] - 3600))
    assert env.attempt(res["run"])["phase"] == "quarantined"
    done = quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: q["created_at"] + 1))
    assert done["class"] == "observation_gap"
    assert quarantine.settlements(env.store, att)[0]["class"] == "observation_gap"


def test_a_gap_recorded_while_settling_refuses_the_stale_inventory(env):
    res, att = survivor_quarantine(env)
    q = quarantine.get(env.store, att)
    real = env.scanner.handles

    def handles_while_a_gap_lands():
        record_gap(env, att, "process_scan_failed: ps: operation not permitted")
        return real()

    env.scanner.handles = handles_while_a_gap_lands
    with pytest.raises(quarantine.SettlementRefused, match="stale inventory"):
        quarantine.settle(env.store, att, **settle_args(env, att, booted_at=lambda: q["created_at"] + 1))
    assert quarantine.settlements(env.store) == [] and env.attempt(res["run"])["phase"] == "quarantined"


def test_a_late_watcher_poll_never_changes_a_quarantined_observation(env):
    res, att = survivor_quarantine(env)
    with env.store.read() as c:
        before = sweep.version(c, att)

    class Failing(OrcaStateScanner):
        def processes(self):
            raise sweep.ScanError("ps: operation not permitted")

    gaps = sweep.poll(env.store, att, Failing(env.state_path), Path(env.handle(res["run"])["stage"]))
    assert not any(g.startswith("process_scan_failed") for g in gaps)
    with env.store.read() as c:
        assert sweep.version(c, att) == before
    assert quarantine.settle(env.store, att, **settle_args(env, att))["class"] == "known_survivor"  # no restart
