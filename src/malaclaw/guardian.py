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


def _stop(child: subprocess.Popen) -> None:
    try:
        child.terminate()
        child.wait(timeout=5)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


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
    signal.signal(signal.SIGTERM, lambda *_: (_stop(child), sys.exit(143)))
    while True:
        rc = child.poll()
        if rc is not None:
            return rc if rc >= 0 else 128 - rc
        if os.getppid() != parent:
            _stop(child)
            return 98
        if time.time() > hard:
            _stop(child)
            return 124
        time.sleep(0.2)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
