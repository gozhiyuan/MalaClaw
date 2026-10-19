"""G01: when the guardian cannot inspect its process group, cleanup is still guaranteed (whole-group kill),
and the supervisor still learns the worker's own exit status from the launch marker."""
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

from malaclaw import procs
from test_process_tree import STUBBORN, SLEEPER, gone, kill, wait_file, worker_with_descendant

SRC = str(Path(__file__).resolve().parents[1] / "src")
# A guardian whose process-table inspection always fails.
BLIND = ("import sys; from malaclaw import procs; procs.group_members = lambda pg: None; "
         "from malaclaw.guardian import main; sys.exit(main(sys.argv[1:]))")


def blind_guardian(tmp_path, hard, child_code):
    r, w = os.pipe()
    g = subprocess.Popen([sys.executable, "-c", BLIND, str(r), str(hard), str(tmp_path / "launch.json"),
                          str(os.getpid()), "--", sys.executable, "-c", child_code],
                         pass_fds=(r,), process_group=0, env={**os.environ, "PYTHONPATH": SRC})
    os.close(r)
    os.write(w, b"G")
    os.close(w)
    return g


def marker(tmp_path):
    return json.loads((tmp_path / "launch.json").read_text())


@pytest.mark.parametrize("descendant", [SLEEPER, STUBBORN])
def test_normal_exit_with_failed_inspection_kills_group(tmp_path, descendant):
    pidfile = tmp_path / "d.pid"
    g = blind_guardian(tmp_path, time.time() + 60, worker_with_descendant(pidfile, descendant, exit_after=0.5))
    try:
        rc = g.wait(timeout=30)
        pid = wait_file(pidfile)
        assert gone(pid), "descendant survived a guardian whose inspection failed"
        assert rc != 0
        m = marker(tmp_path)
        assert m["cleanup"] == "group_killed" and m["worker_rc"] == 0
    finally:
        if pidfile.exists():
            kill(int(pidfile.read_text()))


def test_deadline_with_failed_inspection_kills_group(tmp_path):
    pidfile = tmp_path / "d.pid"
    g = blind_guardian(tmp_path, time.time() + 2, worker_with_descendant(pidfile, STUBBORN))
    try:
        g.wait(timeout=30)
        assert gone(wait_file(pidfile))
        m = marker(tmp_path)
        assert m["cleanup"] == "group_killed" and m["worker_rc"] == 124
    finally:
        if pidfile.exists():
            kill(int(pidfile.read_text()))


def test_cancellation_with_failed_inspection_kills_group(tmp_path):
    pidfile = tmp_path / "d.pid"
    g = blind_guardian(tmp_path, time.time() + 60, worker_with_descendant(pidfile, STUBBORN))
    try:
        pid = wait_file(pidfile)
        os.kill(g.pid, signal.SIGTERM)
        g.wait(timeout=30)
        assert gone(pid)
        assert marker(tmp_path)["worker_rc"] == 143
    finally:
        kill(pid)


def test_supervisor_reads_worker_status_after_group_kill():
    from malaclaw.supervise import worker_returncode

    assert worker_returncode(-signal.SIGKILL, {"status": "started", "cleanup": "group_killed", "worker_rc": 0}) == 0
    assert worker_returncode(-signal.SIGKILL, {"status": "started"}) == -signal.SIGKILL
    assert worker_returncode(3, None) == 3
