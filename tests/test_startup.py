"""T01: worker startup ownership. Real child processes; every test cleans up descendants."""
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

from malaclaw import jobs, procs
from malaclaw.jobs import JobSpec, Limits, WorkspacePlan

SRC = str(Path(__file__).resolve().parents[1] / "src")

WORKER = ("import os,time; from pathlib import Path; Path('worker.pid').write_text(str(os.getpid()));"
          "Path('out').mkdir(exist_ok=True); Path('out/x.txt').write_text('x'); time.sleep(60)")


def spec(wall=60):
    return JobSpec(app="t", job_type="j", version="1", inputs={"t": str(time.time())}, adapter="script",
                   adapter_options={"argv": [sys.executable, "-c", WORKER]}, prompt="p",
                   workspace=WorkspacePlan(), outputs=[], limits=Limits(wall_seconds=wall), reuse=False)


def crash_supervisor(home, store, when: str, s=None):
    """Run a real supervisor that os._exit()s at a chosen point. Returns (admission, workdir)."""
    s = s or spec()
    a = jobs.admit(store, home, s)
    wd = jobs.prepare_workdir(home, a.attempt_id, s)
    with store.tx() as c:
        store.set_attempt(c, a.attempt_id, workdir=str(wd))
    boot = f'''
import os, sys
from malaclaw.store import Store
from malaclaw.supervise import Supervisor
orig = Store.set_attempt
def hook(self, c, attempt_id, **f):
    if {when!r} == "before_launch" and f.get("phase") == "starting":
        orig(self, c, attempt_id, **f); c.execute("COMMIT"); os._exit(99)
    if {when!r} == "before_registration" and "worker_pid" in f:
        os._exit(99)
    if {when!r} == "after_registration" and f.get("dispatch") == "dispatched":
        import time
        from pathlib import Path
        wd = Path(c.execute("SELECT workdir FROM attempts WHERE id=?", (attempt_id,)).fetchone()[0])
        for _ in range(100):
            if (wd / "worker.pid").exists():
                break
            time.sleep(0.05)
        os._exit(99)
    return orig(self, c, attempt_id, **f)
Store.set_attempt = hook
Supervisor(sys.argv[1]).main()
'''
    p = subprocess.Popen([sys.executable, "-c", boot, a.attempt_id], start_new_session=True,
                         env={**os.environ, "MALACLAW_HOME": str(home.root),
                              "PYTHONPATH": SRC + os.pathsep + os.environ.get("PYTHONPATH", "")})
    assert p.wait(timeout=20) == 99
    return a, wd


def _wait_gone(pidfile: Path, timeout=10):
    if not pidfile.exists():
        return True
    pid = int(pidfile.read_text())
    deadline = time.time() + timeout
    while time.time() < deadline:
        st = procs._ps(pid, "stat")
        if st is None or st.startswith("Z"):
            return True
        time.sleep(0.1)
    os.kill(pid, signal.SIGKILL)
    return False


def test_death_before_launch_is_known_not_dispatched(store, home):
    a, wd = crash_supervisor(home, store, "before_launch")
    jobs.reconcile(store, home)
    att = store.get_attempt(a.attempt_id)
    assert (att["phase"], att["dispatch"]) == ("ended", "known_not_dispatched")
    assert not (wd / "worker.pid").exists()


def test_death_before_registration_never_dispatches(store, home):
    a, wd = crash_supervisor(home, store, "before_registration")
    time.sleep(1.5)  # an abandoned guardian must exit without starting the model
    assert not (wd / "worker.pid").exists()
    jobs.reconcile(store, home)
    att = store.get_attempt(a.attempt_id)
    assert (att["phase"], att["dispatch"]) == ("ended", "known_not_dispatched")
    again = jobs.admit(store, home, spec(), run_id=a.run_id)  # safe: nothing ran
    assert again.attempt_id
    with store.tx() as c:
        store.set_attempt(c, again.attempt_id, phase="ended", dispatch="known_not_dispatched")


def test_death_after_registration_guardian_stops_worker(store, home):
    a, wd = crash_supervisor(home, store, "after_registration")
    deadline = time.time() + 10
    while not (wd / "worker.pid").exists() and time.time() < deadline:
        time.sleep(0.05)
    assert (wd / "worker.pid").exists()
    assert _wait_gone(wd / "worker.pid", timeout=10), "worker outlived its supervisor"
    jobs.reconcile(store, home)
    att = store.get_attempt(a.attempt_id)
    assert (att["phase"], att["outcome"], att["dispatch"]) == ("ended", "lost", "dispatched")
    assert store.usage_for_run(a.run_id)["invocations"] == {"value": 1, "known": True}


def test_guardian_hard_deadline_without_supervisor(home, tmp_path):
    r, w = os.pipe()
    marker = tmp_path / "launch.json"
    g = subprocess.Popen([sys.executable, "-m", "malaclaw.guardian", str(r), str(time.time() + 1), str(marker),
                          str(os.getpid()), "--", sys.executable, "-c", "import time; time.sleep(60)"],
                         pass_fds=(r,), process_group=0, cwd=tmp_path,
                         env={**os.environ, "PYTHONPATH": SRC})
    os.close(r)
    os.write(w, b"G")
    try:
        assert g.wait(timeout=15) == 124
        assert json.loads(marker.read_text())["status"] == "started"
    finally:
        os.close(w)
        try:
            os.killpg(g.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def test_guardian_exec_failure_reported(home, tmp_path):
    r, w = os.pipe()
    marker = tmp_path / "launch.json"
    g = subprocess.Popen([sys.executable, "-m", "malaclaw.guardian", str(r), str(time.time() + 30), str(marker),
                          str(os.getpid()), "--", "/nonexistent/worker"], pass_fds=(r,), cwd=tmp_path,
                         env={**os.environ, "PYTHONPATH": SRC})
    os.close(r)
    os.write(w, b"G")
    os.close(w)
    assert g.wait(timeout=10) == 127
    assert json.loads(marker.read_text())["status"] == "exec_failed"


def test_uncertain_attempt_blocks_run_and_capacity_until_settled(store, home, monkeypatch):
    from helpers import make_attempt, make_run

    monkeypatch.setenv("MALACLAW_MAX_WORKERS", "1")
    run = make_run(store, "ru")
    with store.tx() as c:
        store.set_run(c, run, spec_json=spec().to_json(), exec_status="interrupted", reason="worker_uncertain")
    make_attempt(store, run, "au", phase="uncertain", dispatch="dispatched")
    with pytest.raises(jobs.AlreadyActive):
        jobs.admit(store, home, spec(), run_id=run)
    jobs.accept_usage(store, "au", by="me")  # accounting disposition does not settle the worker
    with pytest.raises(jobs.AlreadyActive):
        jobs.admit(store, home, spec(), run_id=run)
    other = jobs.admit(store, home, spec())
    assert (other.exec_status, other.reason) == ("queued", "capacity")
    assert jobs.settle(store, home, "au", by="me") == "settled"
    assert store.get_attempt("au")["phase"] == "ended"
    assert jobs.admit(store, home, spec(), run_id=run).attempt_id


def test_settle_stops_identified_worker_then_settles(store, home):
    from helpers import make_attempt, make_run

    run = make_run(store, "rs")
    leader = subprocess.Popen(["sh", "-c", "sleep 60 & wait"], start_new_session=True)
    time.sleep(0.3)
    try:
        make_attempt(store, run, "as", phase="uncertain", dispatch="dispatched", worker_pid=leader.pid,
                     worker_pgid=leader.pid, worker_start=procs.start_time(leader.pid))
        assert jobs.settle(store, home, "as", by="me") == "settled"
        leader.wait(timeout=10)
        assert procs.group_members(leader.pid) == []
    finally:
        try:
            os.killpg(leader.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def test_settle_refuses_while_worker_cannot_be_stopped(store, home, monkeypatch):
    from helpers import make_attempt, make_run

    run = make_run(store, "rs2")
    make_attempt(store, run, "as2", phase="uncertain", dispatch="dispatched", worker_pid=1, worker_pgid=1,
                 worker_start="x")
    monkeypatch.setattr(procs, "stop_worker", lambda *a, **k: False)
    assert jobs.settle(store, home, "as2", by="me") == "still_running"
    assert store.get_attempt("as2")["phase"] == "uncertain"


def test_late_supervisor_end_does_not_overwrite_successor(store, home):
    from helpers import make_attempt, make_run
    from malaclaw.supervise import Supervisor

    run = make_run(store, "rl", fence=2)
    with store.tx() as c:
        store.set_run(c, run, spec_json=spec().to_json(), exec_status="running")
    wd = home.attempts / "old"
    (wd / "out").mkdir(parents=True)
    make_attempt(store, run, "old", fence=1, phase="ended", workdir=str(wd), seq=1)
    make_attempt(store, run, "new", fence=2, phase="running", workdir=str(wd), seq=2)
    sup = Supervisor("old")
    sup.end("completed", ("completed", None, None))
    assert store.get_run(run)["exec_status"] == "running"
    assert store.get_attempt("old")["outcome"] is None
