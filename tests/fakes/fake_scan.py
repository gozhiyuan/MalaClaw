"""Mocked process snapshots and handle listings for the observe-only sweep. Nothing here sends a signal."""
from __future__ import annotations

import json
import os
from pathlib import Path

from malaclaw.sweep import OpenHandle, Proc, ScanError

START = "Thu Dec 17 09:00:00 2026"


def proc(pid: int, ppid: int = 1, start: str = START, stat: str = "S") -> Proc:
    return Proc(pid, ppid, start, stat)


class FakeScanner:
    """A process table and handle listing under test control. `procs` maps pid -> Proc; pid 1 and this process
    are always present. Set `fail_procs` / `fail_handles` to a message to make that scan fail."""

    def __init__(self, procs: dict[int, Proc] | None = None, handles: list[OpenHandle] | None = None):
        self.procs = dict(procs or {})
        self.handle_rows = list(handles or [])
        self.fail_procs: str | None = None
        self.fail_handles: str | None = None
        self.calls = {"processes": 0, "handles": 0}

    def base(self) -> dict[int, Proc]:
        return {1: proc(1, 0, stat="Ss"), os.getpid(): proc(os.getpid())}

    def processes(self) -> dict[int, Proc]:
        self.calls["processes"] += 1
        if self.fail_procs:
            raise ScanError(self.fail_procs)
        return {**self.base(), **self.procs}

    def handles(self) -> list[OpenHandle]:
        self.calls["handles"] += 1
        if self.fail_handles:
            raise ScanError(self.fail_handles)
        return list(self.handle_rows)


class OrcaStateScanner(FakeScanner):
    """Adds one agent process per fake-Orca dispatch whose liveness is not `exited`, with the dispatch's
    synthetic agentPid, so the sweep sees the agent while Orca reports it live."""

    def __init__(self, state_path: Path, **kw):
        super().__init__(**kw)
        self.state_path = state_path

    def processes(self) -> dict[int, Proc]:
        rows = super().processes()
        try:
            state = json.loads(self.state_path.read_text())
        except FileNotFoundError:
            return rows
        for d in state["dispatches"]:
            if d.get("agentPid") and d.get("liveness") != "exited":
                rows[d["agentPid"]] = proc(d["agentPid"])
        return rows
