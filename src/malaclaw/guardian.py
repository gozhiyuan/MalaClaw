"""Private launch shim: `python -m malaclaw.guardian <go_fd> <hard_deadline> <marker> <supervisor_pid> -- <cmd...>`.

The supervisor starts the guardian, records its identity durably, then writes a single "G" byte to the
pipe. Before "G" nothing is executed; if the supervisor dies first the pipe closes and the guardian exits
(97) without starting the model. After "G" the guardian records `launching` in the marker *before*
starting the worker, so a missing marker always means "never dispatched". It stops the worker if its
supervisor disappears (98) or at a hard backstop deadline (124). It is a process-lifecycle helper only.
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


def _cleanup_group(child: subprocess.Popen | None, grace: float = 5.0) -> None:
    """Stop the worker and every other member of the guardian's process group (its descendants).

    The guardian is the group leader, so members are signalled individually and the guardian itself is
    never hit by its own cleanup. Anything still present after `grace` is killed.
    """
    from .procs import group_members

    me = os.getpgrp()

    def members() -> list[int]:
        found = group_members(me)
        return [] if found is None else found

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
            return
        time.sleep(0.1)
    for pid in members():
        try:
            os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    deadline = time.time() + grace
    while time.time() < deadline and members():
        if child is not None:
            child.poll()
        time.sleep(0.1)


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
            _cleanup_group(None)  # the worker exited: no owned descendant may keep running
            return rc if rc >= 0 else 128 - rc
        code = (stopping[0] if stopping else
                98 if os.getppid() != parent else
                124 if time.time() > hard else None)
        if code is not None:
            _cleanup_group(child)
            return code
        time.sleep(0.2)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
