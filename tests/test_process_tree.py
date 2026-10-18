"""F02/F03: owned process groups are cleaned up completely; uncertainty is never reported as success."""
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

from malaclaw import jobs, procs
from malaclaw.store import Store

SRC = str(Path(__file__).resolve().parents[1] / "src")
SLEEPER = "import time; time.sleep(60)"
STUBBORN = "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"


def worker_with_descendant(pidfile: Path, descendant=SLEEPER, exit_after=None):
    tail = f"time.sleep({exit_after})" if exit_after is not None else "time.sleep(60)"
    return ("import subprocess,time,sys; from pathlib import Path; "
            f"p=subprocess.Popen([sys.executable,'-c',{descendant!r}]); "
            f"Path({str(pidfile)!r}).write_text(str(p.pid)); {tail}")


def gone(pid, timeout=12):
    deadline = time.time() + timeout
    while time.time() < deadline:
        st = procs._ps(pid, "stat")
        if st is None or st.startswith("Z"):
            return True
        time.sleep(0.1)
    return False


def kill(pid):
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def guardian(tmp_path, hard, child_code):
    r, w = os.pipe()
    g = subprocess.Popen([sys.executable, "-m", "malaclaw.guardian", str(r), str(hard), str(tmp_path / "launch.json"),
                          str(os.getpid()), "--", sys.executable, "-c", child_code],
                         pass_fds=(r,), process_group=0, env={**os.environ, "PYTHONPATH": SRC})
    os.close(r)
    return g, w


def wait_file(p: Path, timeout=10):
    deadline = time.time() + timeout
    while not p.exists() and time.time() < deadline:
        time.sleep(0.05)
    assert p.exists()
    return int(p.read_text())


@pytest.mark.parametrize("descendant", [SLEEPER, STUBBORN])
def test_guardian_deadline_stops_descendants(tmp_path, descendant):
    pf = tmp_path / "d.pid"
    g, w = guardian(tmp_path, time.time() + 2, worker_with_descendant(pf, descendant))
    os.write(w, b"G"); os.close(w)
    d = wait_file(pf)
    try:
        assert g.wait(timeout=20) == 124
        assert gone(d), "descendant outlived the guardian deadline"
    finally:
        kill(d)


def test_guardian_sigterm_stops_descendants(tmp_path):
    pf = tmp_path / "d.pid"
    g, w = guardian(tmp_path, time.time() + 60, worker_with_descendant(pf, STUBBORN))
    os.write(w, b"G"); os.close(w)
    d = wait_file(pf)
    try:
        os.killpg(g.pid, signal.SIGTERM)  # what cancellation sends
        g.wait(timeout=20)
        assert gone(d)
    finally:
        kill(d)


def test_worker_exit_does_not_leave_descendants(tmp_path):
    pf = tmp_path / "d.pid"
    g, w = guardian(tmp_path, time.time() + 60, worker_with_descendant(pf, SLEEPER, exit_after=0.5))
    os.write(w, b"G"); os.close(w)
    d = wait_file(pf)
    try:
        assert g.wait(timeout=20) == 0
        assert gone(d), "descendant left running after the worker exited"
    finally:
        kill(d)


def test_supervisor_death_stops_descendants(store, home, tmp_path):
    from test_startup import crash_supervisor, spec

    pf = tmp_path / "d.pid"
    s = spec()
    code = ("import subprocess,time,sys,os; from pathlib import Path; "
            f"p=subprocess.Popen([sys.executable,'-c',{STUBBORN!r}]); "
            f"Path({str(pf)!r}).write_text(str(p.pid)); "
            "Path('worker.pid').write_text(str(os.getpid())); time.sleep(60)")
    s.adapter_options = {"argv": [sys.executable, "-c", code]}
    adm, wd = crash_supervisor(home, store, "after_registration", s)
    d = wait_file(pf)
    try:
        assert gone(d, timeout=20), "descendant survived supervisor death without any reconcile"
    finally:
        kill(d)
        jobs.reconcile(store, home)


def test_zombie_leader_group_is_cleaned_not_certified():
    leader = subprocess.Popen([sys.executable, "-c",
        "import subprocess,sys,time; p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)']); "
        "print(p.pid,flush=True);time.sleep(0.5)"], process_group=0, stdout=subprocess.PIPE, text=True)
    child = int(leader.stdout.readline())
    start = procs.start_time(leader.pid)
    try:
        time.sleep(1)  # leader exits but is not reaped: a zombie with the recorded identity
        assert procs.stop_worker(leader.pid, leader.pid, start, grace=2) is True
        assert gone(child), "child left alive"
    finally:
        kill(child)
        leader.wait(timeout=5)


def test_reused_pid_is_not_ours():
    other = subprocess.Popen(["sleep", "30"], process_group=0)
    try:
        assert procs.stop_worker(other.pid, other.pid, "Thu Jan  1 00:00:00 1970") is True
        assert other.poll() is None  # never signalled
    finally:
        other.kill(); other.wait()


def test_absent_leader_with_no_members_is_stopped():
    assert procs.stop_worker(99999999, 99999999, "x") is True


def test_failed_inspection_is_uncertain(monkeypatch):
    p = subprocess.Popen(["sleep", "30"], process_group=0)
    start = procs.start_time(p.pid)
    p.kill(); p.wait()
    monkeypatch.setattr(procs, "group_members", lambda pgid: None)
    assert procs.stop_worker(p.pid, p.pid, start) is False


def test_settle_refuses_while_owned_descendant_lives(store, home, tmp_path):
    from helpers import make_attempt, make_run

    leader = subprocess.Popen([sys.executable, "-c",
        "import subprocess,sys,time; p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)']); "
        "print(p.pid,flush=True);time.sleep(0.3)"], process_group=0, stdout=subprocess.PIPE, text=True)
    child = int(leader.stdout.readline())
    start = procs.start_time(leader.pid)
    time.sleep(0.8)
    try:
        run = make_run(store, "rz")
        make_attempt(store, run, "az", phase="uncertain", dispatch="dispatched", worker_pid=leader.pid,
                     worker_pgid=leader.pid, worker_start=start)
        assert jobs.settle(store, home, "az", by="me") == "settled"
        assert gone(child)
    finally:
        kill(child)
        leader.wait(timeout=5)
