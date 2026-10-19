"""Private launch shim: `python -m malaclaw.guardian <go_fd> <hard_deadline> <marker> <supervisor_pid> -- <cmd...>`.

The supervisor starts the guardian, records its identity durably, then writes a single "G" byte to the
pipe. Before "G" nothing is executed; if the supervisor dies first the pipe closes and the guardian exits
(97) without starting the model. After "G" the guardian records `launching` in the marker *before*
starting the worker, so a missing marker always means "never dispatched". It stops the worker if its
supervisor disappears (98) or at a hard backstop deadline (124). It is a process-lifecycle helper only.

Cleanup never depends on a successful process-table read: if the group cannot be inspected, the guardian
records the worker's own status in the marker (`cleanup: group_killed`, `worker_rc`) and kills its whole
process group, itself included, with one SIGKILL.
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path


def _mark(marker: Path, **data) -> None:
    tmp = marker.with_suffix(".tmp")
    tmp.write_text(json.dumps({**data, "at": time.time()}))
    os.replace(tmp, marker)


class _Blind(Exception):
    """The process group could not be inspected."""


def _cleanup_group(child: subprocess.Popen | None, grace: float = 5.0) -> bool:
    """Stop the worker and every other member of the guardian's process group (its descendants).

    The guardian is the group leader, so members are signalled individually and the guardian itself is
    never hit by its own cleanup. Anything still present after `grace` is killed. Returns False when the
    group could not be inspected, i.e. emptiness is not confirmed.
    """
    from . import procs

    me = os.getpgrp()

    def members() -> list[int]:
        found = procs.group_members(me)
        if found is None:
            raise _Blind
        return found

    try:
        return _stop_members(child, members, grace)
    except _Blind:
        return False


def _stop_members(child, members, grace: float) -> bool:
    targets = members()
    if child is not None and child.poll() is None and child.pid not in targets:
        targets.append(child.pid)
    for pid in targets:
        try:
            os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
    deadline = time.time() + grace
    while time.time() < deadline:
        if child is not None:
            child.poll()
        if not members():
            return True
        time.sleep(0.1)
    for pid in members():
        try:
            os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    deadline = time.time() + grace
    while time.time() < deadline:
        if child is not None:
            child.poll()
        if not members():
            return True
        time.sleep(0.1)
    return False


def _kill_own_group(marker: Path, worker_rc: int, pid: int) -> None:
    """Last resort: SIGTERM then SIGKILL the whole group, guardian included. Does not return."""
    _mark(marker, status="started", pid=pid, cleanup="group_killed", worker_rc=worker_rc)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    me = os.getpgrp()
    try:
        os.killpg(me, signal.SIGTERM)
    except OSError:
        pass
    time.sleep(2.0)
    os.killpg(me, signal.SIGKILL)
    os._exit(137)  # unreachable unless SIGKILL could not be delivered


def main(argv: list[str]) -> int:
    fd, hard, marker, parent = int(argv[0]), float(argv[1]), Path(argv[2]), int(argv[3])
    if argv[4] != "--" or len(argv) < 6:
        return 2
    cmd = argv[5:]
    try:
        go = os.read(fd, 1)
    except OSError:
        go = b""
    os.close(fd)
    # The supervisor is named explicitly: if it is already gone (even if it said go), nothing runs.
    if go != b"G" or os.getppid() != parent:
        return 97
    _mark(marker, status="launching")
    try:
        child = subprocess.Popen(cmd)
    except OSError as e:
        _mark(marker, status="exec_failed", error=str(e))
        return 127
    _mark(marker, status="started", pid=child.pid)
    stopping = []
    signal.signal(signal.SIGTERM, lambda *_: stopping.append(143))
    while True:
        rc = child.poll()
        if rc is not None:
            rc = rc if rc >= 0 else 128 - rc
            # The worker exited: no owned descendant may keep running.
            if not _cleanup_group(None):
                _kill_own_group(marker, rc, child.pid)
            return rc
        code = (stopping[0] if stopping else
                98 if os.getppid() != parent else
                124 if time.time() > hard else None)
        if code is not None:
            if not _cleanup_group(child):
                _kill_own_group(marker, code, child.pid)
            return code
        time.sleep(0.2)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
