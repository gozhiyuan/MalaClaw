"""Mocked process snapshots, handle listings and environment markers for the observe-only sweep. Nothing here
sends a signal or reads the real machine."""
from __future__ import annotations

import json
import os
import time
from pathlib import Path

from malaclaw.sweep import LSTART, MarkerRead, OpenHandle, Proc, ScanError

START = "Thu Dec 17 09:00:00 2026"  # before any attempt in these tests begins


def lstart(t: float) -> str:
    return time.strftime(LSTART, time.localtime(t))


def proc(pid: int, ppid: int = 1, start: str = START, stat: str = "S", pgid: int | None = None,
         sid: int | None = None, tty: str = "", uid: int = -1) -> Proc:
    return Proc(pid, ppid, start, stat, pgid=pid if pgid is None else pgid, sid=pid if sid is None else sid,
                tty=tty, uid=uid)


class FakeScanner:
    """A process table, handle listing and marker table under test control. `procs` maps pid -> Proc; pid 1 and
    this process are always present. `markers` maps pid -> MarkerRead (default: readable, no marker). Set
    `fail_procs` / `fail_handles` to a message to make that scan fail."""

    def __init__(self, procs: dict[int, Proc] | None = None, handles: list[OpenHandle] | None = None):
        self.procs = dict(procs or {})
        self.handle_rows = list(handles or [])
        self.markers: dict[int, MarkerRead] = {}
        self.fail_procs: str | None = None
        self.fail_handles: str | None = None
        self.calls = {"processes": 0, "handles": 0, "marker": 0}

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

    def marker(self, pid: int) -> MarkerRead:
        self.calls["marker"] += 1
        return self.markers.get(pid, MarkerRead(True))


class OrcaStateScanner(FakeScanner):
    """Adds one agent process per fake-Orca dispatch whose liveness is not `exited`: the dispatch's synthetic
    agentPid, started when the dispatch was created, on its own terminal (ttys<seq>), leading its own process
    group and session, and carrying the dispatch's terminal handle as its marker."""

    def __init__(self, state_path: Path, **kw):
        super().__init__(**kw)
        self.state_path = state_path

    def _state(self) -> dict | None:
        try:
            return json.loads(self.state_path.read_text())
        except FileNotFoundError:
            return None

    def agents(self) -> dict[int, dict]:
        state = self._state()
        if state is None:
            return {}
        return {d["agentPid"]: d for d in state["dispatches"]
                if d.get("agentPid") and d.get("liveness") != "exited"}

    def processes(self) -> dict[int, Proc]:
        rows = super().processes()
        if self.fail_procs:
            return rows
        for pid, d in self.agents().items():
            rows.setdefault(pid, proc(pid, start=lstart(d["createdAt"]), tty=f"ttys{pid - 50000:03d}"))
        return rows

    def marker(self, pid: int) -> MarkerRead:
        if pid not in self.markers and pid in self.agents():
            self.calls["marker"] += 1
            return MarkerRead(True, self.agents()[pid]["terminal"])
        return super().marker(pid)
