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
