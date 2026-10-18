import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from malaclaw import artifacts, jobs, procs
from malaclaw.jobs import JobSpec, Limits, WorkspacePlan
from malaclaw.store import Store

FAKES = Path(__file__).parent / "fakes"


def spec(script="write_out.py", wall=60, interval=30.0, stable=5.0, argv=None, validator="fake_validators:needs_ok",
         name="job", outputs=("result.txt",)):
    return JobSpec(app="t", job_type=name, version="1", inputs={"n": name + str(time.time())}, adapter="script",
                   adapter_options={"argv": argv or [sys.executable, str(FAKES / script)]}, prompt="hello",
                   workspace=WorkspacePlan(files={"brief.md": "the brief"}), outputs=list(outputs),
                   validator=validator, limits=Limits(wall_seconds=wall, snapshot_interval=interval,
                                                      stable_seconds=stable))


def run(store, home, s, timeout=60):
    adm = jobs.submit(s, home=home, wait=True, timeout=timeout)
    return adm, store.get_run(adm.run_id)


def test_happy_path_complete(store, home):
    adm, r = run(store, home, spec())
    assert (r["exec_status"], r["artifact_status"]) == ("completed", "complete")
    sha = artifacts.latest(store, adm.run_id, ("complete",))
    assert (home.artifacts / sha / "result.txt").read_text() == "ok:hello"
    att = store.get_attempt(adm.attempt_id)
    assert (att["phase"], att["dispatch"], att["outcome"]) == ("ended", "dispatched", "completed")
    assert store.usage_for_run(adm.run_id)["invocations"] == {"value": 1, "known": True}


def test_invalid_output_preserved(store, home, monkeypatch):
    monkeypatch.setenv("FAKE_CONTENT", "bad")
    adm, r = run(store, home, spec())
    assert (r["exec_status"], r["reason"]) == ("failed", "invalid_output")
    sha = artifacts.latest(store, adm.run_id, ("rejected",))
    assert (home.artifacts / sha / "result.txt").read_text() == "bad"
    assert "result not ok" in jobs.status(store, home, adm.run_id)["diagnostics"]["problems"]


def test_missing_declared_output_is_invalid(store, home):
    adm, r = run(store, home, spec(outputs=("result.txt", "missing.md"), validator=None))
    assert r["reason"] == "invalid_output"


def test_worker_nonzero_exit_failed(store, home, monkeypatch):
    monkeypatch.setenv("FAKE_EXIT", "3")
    adm, r = run(store, home, spec())
    assert (r["exec_status"], r["reason"]) == ("failed", "worker_error")
    assert artifacts.latest(store, adm.run_id, ("partial",))


def test_timeout_interrupts(store, home):
    t = time.time()
    adm, r = run(store, home, spec("sleeper.py", wall=2), timeout=30)
    assert (r["exec_status"], r["reason"]) == ("interrupted", "timeout")
    assert time.time() - t < 20
    att = store.get_attempt(adm.attempt_id)
    assert not procs.alive(att["worker_pid"], att["worker_start"])
    assert artifacts.latest(store, adm.run_id, ("partial",))


def test_partial_snapshots(store, home, monkeypatch):
    monkeypatch.setenv("FAKE_DELAY", "3")
    adm, r = run(store, home, spec(interval=0.5, stable=0.5))
    with store.read() as c:
        kinds = [x["kind"] for x in c.execute("SELECT kind FROM artifacts WHERE run_id=?", (adm.run_id,))]
    assert "partial" in kinds and "complete" in kinds


def test_spawn_refused_releases(store, home):
    adm, r = run(store, home, spec(argv=["/nonexistent/bin/worker"]))
    att = store.get_attempt(adm.attempt_id)
    assert (r["exec_status"], r["reason"]) == ("failed", "spawn_refused")
    assert att["dispatch"] == "known_not_dispatched"


def test_workspace_violation(store, home, monkeypatch):
    monkeypatch.setenv("FAKE_TAMPER", "1")
    adm, r = run(store, home, spec())
    assert (r["exec_status"], r["reason"]) == ("failed", "workspace_violation")


def test_readonly_inputs_copied(store, home, tmp_path):
    src = tmp_path / "srcs"
    src.mkdir()
    (src / "a.txt").write_text("A")
    s = spec()
    s.workspace.readonly = {"sources": str(src)}
    adm, r = run(store, home, s)
    wd = Path(store.get_attempt(adm.attempt_id)["workdir"])
    assert (wd / "sources" / "a.txt").read_text() == "A"
    assert not os.access(wd / "sources" / "a.txt", os.W_OK)


def test_cli_death_does_not_stop_supervision(store, home):
    code = ("import sys; sys.path.insert(0, %r); from test_supervise import spec; from malaclaw import jobs;"
            "from malaclaw.home import get_home; a = jobs.submit(spec('sleeper.py', wall=2), home=get_home());"
            "print(a.run_id)" % str(Path(__file__).parent))
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60)
    run_id = out.stdout.strip().splitlines()[-1]
    r = jobs.wait_run(store, run_id, timeout=30)
    assert (r["exec_status"], r["reason"]) == ("interrupted", "timeout")


def test_home_with_space(store, home):
    assert " " in str(home.root)
    adm, r = run(store, home, spec())
    assert r["exec_status"] == "completed"


def test_supervisor_crash_kills_worker_and_marks_usage_unknown(store, home):
    from helpers import make_attempt, make_run
    from malaclaw.supervise import Supervisor

    s = spec()
    run_id = make_run(store, "run-crash")
    with store.tx() as c:
        store.set_run(c, run_id, spec_json=s.to_json())
    w = subprocess.Popen(["sleep", "60"], start_new_session=True)
    wd = home.attempts / "att-crash"
    (wd / "out").mkdir(parents=True)
    (wd / "launch.json").write_text('{"status": "started"}')
    make_attempt(store, run_id, "att-crash", phase="running", dispatch="dispatched", workdir=str(wd),
                 worker_pid=w.pid, worker_pgid=w.pid, worker_start=procs.start_time(w.pid))
    Supervisor("att-crash").crash()
    w.wait(timeout=15)
    att = store.get_attempt("att-crash")
    assert (att["phase"], att["outcome"], att["dispatch"]) == ("ended", "supervisor_error", "dispatched")
    assert store.usage_for_run(run_id)["input_tokens"]["known"] is False


def test_supervisor_crash_before_dispatch_releases(store, home):
    from helpers import make_attempt, make_run
    from malaclaw.supervise import Supervisor

    run_id = make_run(store, "run-crash2")
    with store.tx() as c:
        store.set_run(c, run_id, spec_json=spec().to_json())
    wd = home.attempts / "att-crash2"
    (wd / "out").mkdir(parents=True)
    make_attempt(store, run_id, "att-crash2", phase="starting", workdir=str(wd))
    Supervisor("att-crash2").crash()
    assert store.get_attempt("att-crash2")["dispatch"] == "known_not_dispatched"


def test_seeded_out_files_are_writable(store, home, tmp_path):
    seed = tmp_path / "seed"
    (seed / "sub").mkdir(parents=True)
    (seed / "sub" / "m.md").write_text("x")
    os.chmod(seed / "sub" / "m.md", 0o444)
    s = spec()
    s.workspace.seed_out = {"draft": str(seed)}
    adm = jobs.admit(store, home, s)
    wd = jobs.prepare_workdir(home, adm.attempt_id, s)
    assert os.access(wd / "out" / "draft" / "sub" / "m.md", os.W_OK)
