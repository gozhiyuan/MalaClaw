"""Process identity. A process is identified by pid + start time; a pid alone is never trusted."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
from pathlib import Path


def _ps(pid: int, field: str) -> str | None:
    try:
        out = subprocess.run(["ps", "-o", f"{field}=", "-p", str(pid)], capture_output=True, text=True,
                             env={**os.environ, "LC_ALL": "C"}, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    val = out.stdout.strip()
    return val or None


def start_time(pid: int) -> str | None:
    if pid <= 0:
        return None
    if sys.platform.startswith("linux"):
        try:
            data = Path(f"/proc/{pid}/stat").read_text()
        except OSError:
            return None
        return data.rsplit(")", 1)[1].split()[19]  # field 22 overall
    return _ps(pid, "lstart")


def _zombie(pid: int) -> bool:
    st = _ps(pid, "stat")
    return st is None or st.startswith("Z")


def alive(pid: int | None, start: str | None) -> bool:
    if not pid or not start:
        return False
    cur = start_time(pid)
    return cur is not None and cur == start and not _zombie(pid)


def liveness(pid: int | None, start: str | None) -> str:
    """"alive", "dead" or "unknown" for a recorded identity. Only a positive answer counts: a record without a
    start time, or a probe that fails, is "unknown", never "dead"."""
    if not pid or pid <= 0 or not start:
        return "unknown"
    if sys.platform.startswith("linux"):
        try:
            data = Path(f"/proc/{pid}/stat").read_text()
        except FileNotFoundError:
            return "dead"
        except OSError:
            return "unknown"
        try:
            fields = data.rsplit(")", 1)[1].split()
            state, cur = fields[0], fields[19]
        except IndexError:
            return "unknown"
        return "alive" if cur == start and state != "Z" else "dead"
    try:
        out = subprocess.run(["ps", "-o", "lstart=,stat=", "-p", str(pid)], capture_output=True, text=True,
                             env={**os.environ, "LC_ALL": "C"}, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return "unknown"
    parts = out.stdout.split()
    if out.returncode != 0:
        return "dead" if out.returncode == 1 and not parts and not out.stderr.strip() else "unknown"
    if len(parts) != 6:
        return "unknown"
    same = " ".join(parts[:5]) == " ".join(start.split())
    return "alive" if same and not parts[5].startswith("Z") else "dead"


def signal_group(pgid: int, pid: int, start: str | None, sig: int) -> bool:
    """Signal a process group only if its leader still has the recorded identity."""
    if not alive(pid, start):
        return False
    try:
        os.killpg(pgid, sig)
    except ProcessLookupError:
        return False
    except PermissionError:
        return False
    return True


def terminate_group(pgid: int, pid: int, start: str | None, grace: float = 10.0) -> bool:
    if not signal_group(pgid, pid, start, signal.SIGTERM):
        return False
    deadline = time.time() + grace
    while time.time() < deadline:
        if not alive(pid, start):
            _reap(pid)
            _kill_rest(pgid)
            return True
        _reap(pid)
        time.sleep(0.1)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    _reap(pid)
    return True


def _kill_rest(pgid: int) -> None:
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _reap(pid: int) -> None:
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass


def group_members(pgid: int) -> list[int] | None:
    """Live non-leader processes in a process group, or None if the process table could not be read."""
    try:
        # The ps process itself may be in the inspected group (when the guardian inspects its own group).
        ps = subprocess.Popen(["ps", "-A", "-o", "pid=,pgid=,stat="], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, text=True, env={**os.environ, "LC_ALL": "C"})
        stdout, _ = ps.communicate(timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if ps.returncode != 0:
        return None
    members = []
    for line in stdout.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[1].isdigit() and int(parts[1]) == pgid and int(parts[0]) not in (pgid, ps.pid) \
                and not parts[2].startswith("Z"):
            members.append(int(parts[0]))
    return members


def stop_worker(pgid: int | None, pid: int | None, start: str | None, grace: float = 10.0) -> bool:
    """Stop a recorded worker group. True only when nothing of ours is confirmed to be left running.

    - A leader whose pid now has a *different* start time is someone else: never signalled. POSIX does not
      reuse a pid while a process group with that id still has members, so our group is then empty.
    - A leader with the recorded start time, alive or a zombie, is ours: the whole group is stopped.
    - If the process table cannot be read, the answer is uncertain (False), never "stopped".
    """
    if not pid:
        return True
    pgid = pgid or pid
    cur = start_time(pid)
    if cur is not None and start is not None and cur != start:
        return True
    if alive(pid, start):
        terminate_group(pgid, pid, start, grace=grace)
        if alive(pid, start):
            return False
    members = group_members(pgid)
    if members is None:
        return False
    for sig in (signal.SIGTERM, signal.SIGKILL):
        for m in members:
            try:
                os.kill(m, sig)
            except (ProcessLookupError, PermissionError):
                pass
        deadline = time.time() + (grace if sig == signal.SIGTERM else 2 * grace)
        while time.time() < deadline:
            members = group_members(pgid)
            if members is None:
                return False
            if not members:
                return True
            time.sleep(0.1)
    return False
