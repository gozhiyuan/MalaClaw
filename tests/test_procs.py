import os
import subprocess
import sys
import time

from malaclaw import procs


def test_start_time_of_self():
    assert procs.start_time(os.getpid())
    assert procs.start_time(os.getpid()) == procs.start_time(os.getpid())


def test_start_time_missing_pid():
    assert procs.start_time(99999999) is None


def test_alive_false_for_wrong_start():
    assert procs.alive(os.getpid(), procs.start_time(os.getpid()))
    assert not procs.alive(os.getpid(), "Thu Jan  1 00:00:00 1970")
    assert not procs.alive(os.getpid(), None)


def test_signal_group_refuses_on_identity_mismatch():
    p = subprocess.Popen(["sleep", "30"], start_new_session=True)
    try:
        assert not procs.signal_group(p.pid, p.pid, "Thu Jan  1 00:00:00 1970", 15)
        time.sleep(0.2)
        assert p.poll() is None
    finally:
        p.kill()
        p.wait()


def test_terminate_group_kills_child_tree():
    p = subprocess.Popen(["sh", "-c", "sleep 30 & echo $! ; wait"], start_new_session=True,
                         stdout=subprocess.PIPE, text=True)
    child = int(p.stdout.readline())
    st = procs.start_time(p.pid)
    assert procs.terminate_group(p.pid, p.pid, st, grace=5)
    p.wait(timeout=5)
    deadline = time.time() + 5
    while time.time() < deadline and procs.start_time(child):
        time.sleep(0.1)
    assert procs.start_time(child) is None
