"""Which processes the isolated harness may signal, decided only by exact per-run evidence.

A process is the harness's when it carries the run token the harness put in the runtime's environment
(`MALACLAW_ISO_TOKEN=<token>`, inherited by everything `orca serve` starts), or, for a fake agent's detached
sleeper whose environment macOS hides, when its last argument is `<SLEEPER_MARK>:<token>` and its working
directory is inside the runtime folder. A path or name that merely mentions the harness is never evidence.

Every process is recorded with its start time when it is first proven; a signal re-reads the start time
immediately before `kill` and refuses when it changed (a reused PID). A process group is signalled only when its
leader was recorded at launch and every current member carries the evidence.
"""
from __future__ import annotations

import json
import os
import signal as _signal
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

TOKEN_VAR = "MALACLAW_ISO_TOKEN"
SLEEPER_MARK = "malaclaw-fake-sleeper"


class OwnershipError(RuntimeError):
    """A process could not be proven to be this run's; it was not signalled."""


@dataclass(frozen=True)
class ProcInfo:
    pid: int
    ppid: int
    pgid: int
    start: str  # `ps -o lstart`: the kernel's start time, fixed for the life of the process
    text: str  # command line, followed by the environment when the OS shows it
    cwd: str | None = None
    args: str | None = None  # the command line alone (`ps` without -E), where the sleeper mark must be last


def _parse(line: str) -> ProcInfo | None:
    parts = line.split()
    if len(parts) < 9 or not all(p.isdigit() for p in parts[:3]):
        return None
    pid, ppid, pgid = (int(p) for p in parts[:3])
    start = " ".join(parts[3:8])
    text = line.split(None, 8)[8] if len(line.split(None, 8)) > 8 else ""
    return ProcInfo(pid, ppid, pgid, start, text)


def _cwd(pid: int) -> str | None:
    out = subprocess.run(["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"], capture_output=True,
                         text=True).stdout
    return next((ln[1:] for ln in out.splitlines() if ln.startswith("n")), None)


def _ps(*sel: str, env: bool) -> dict[int, ProcInfo]:
    flags = ["-E"] if env else []
    out = subprocess.run(["ps", *flags, "-ww", "-o", "pid=,ppid=,pgid=,lstart=,command=", *sel],
                         capture_output=True, text=True).stdout
    return {p.pid: p for p in map(_parse, out.splitlines()) if p}


def _merge(full: ProcInfo, bare: ProcInfo | None, cwd: str | None = None) -> ProcInfo:
    args = bare.text if bare is not None and bare.start == full.start else None
    return ProcInfo(full.pid, full.ppid, full.pgid, full.start, full.text, cwd, args)


def read_proc(pid: int) -> ProcInfo | None:
    """One process as the OS reports it now, or None when it no longer exists."""
    full = _ps("-p", str(pid), env=True).get(pid)
    if full is None:
        return None
    return _merge(full, _ps("-p", str(pid), env=False).get(pid), _cwd(pid))


def list_procs() -> list[ProcInfo]:
    full, bare = _ps("-ax", env=True), _ps("-ax", env=False)
    return [_merge(p, bare.get(pid)) for pid, p in full.items()]


def _words(text: str) -> list[str]:
    return text.split()


def has_mark(info: ProcInfo, token: str) -> bool:
    """The sleeper mark as the last word of the command line itself, never of the environment after it."""
    words = _words(info.args if info.args is not None else info.text)
    return bool(words) and words[-1] == f"{SLEEPER_MARK}:{token}"


class Owner:
    """Ownership decisions for one run of the harness, with records kept in `<root>/processes.json`."""

    def __init__(self, root: Path, token: str, *, reader: Callable[[int], ProcInfo | None] = read_proc,
                 lister: Callable[[], list[ProcInfo]] = list_procs, kill: Callable[[int, int], None] = os.kill,
                 killpg: Callable[[int, int], None] = os.killpg, me: int | None = None):
        if not token or len(token) < 16:
            raise OwnershipError("a run token of at least 16 characters is required")
        self.root, self.token = Path(root), token
        self.reader, self.lister, self._kill, self._killpg = reader, lister, kill, killpg
        self.me = os.getpid() if me is None else me
        self.path = self.root / "processes.json"

    # -- evidence ----------------------------------------------------------------------------------
    def _inside_root(self, cwd: str | None) -> bool:
        if not cwd:
            return False
        roots = {str(self.root), str(self.root).replace("/private/var/", "/var/", 1)}
        return any(cwd == r or cwd.startswith(r + "/") for r in roots)

    def evidence(self, info: ProcInfo, *, cwd: str | None = None) -> bool:
        words = _words(info.text)
        if f"{TOKEN_VAR}={self.token}" in words:
            return True
        if has_mark(info, self.token):
            return self._inside_root(cwd if cwd is not None else info.cwd)
        return False

    def _ancestors(self) -> set[int]:
        rows = {p.pid: p.ppid for p in self.lister()}
        seen, pid = set(), self.me
        while pid and pid not in seen:
            seen.add(pid)
            pid = rows.get(pid, 0)
        return seen

    # -- records -----------------------------------------------------------------------------------
    def _records(self) -> dict:
        try:
            return json.loads(self.path.read_text())
        except (OSError, ValueError):
            return {}

    def _write(self, records: dict) -> None:
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(records, indent=1))
        os.replace(tmp, self.path)

    def record(self, pid: int, *, role: str = "process") -> ProcInfo:
        """Prove a live process is this run's and record its start time; raise otherwise."""
        info = self.reader(pid)
        if info is None:
            raise OwnershipError(f"pid {pid} does not exist")
        if pid in self._ancestors():
            raise OwnershipError(f"pid {pid} is the harness itself or one of its parents")
        if not self.evidence(info):
            raise OwnershipError(f"pid {pid} carries no evidence of this run")
        records = self._records()
        old = records.get(str(pid))
        if old and old["start"] != info.start:
            raise OwnershipError(f"pid {pid} was recorded with start {old['start']!r}, now {info.start!r}")
        records[str(pid)] = {"start": info.start, "role": role, "pgid": info.pgid}
        self._write(records)
        return info

    def record_launched(self, pid: int, *, role: str = "group-leader") -> ProcInfo:
        """Record a process the harness has just launched itself: it is our direct, unreaped child, so its PID
        cannot have been reused; its start time is kept for the checks before every later signal."""
        info = self.reader(pid)
        if info is None or info.ppid != self.me:
            raise OwnershipError(f"pid {pid} is not a child this process launched")
        records = self._records()
        records[str(pid)] = {"start": info.start, "role": role, "pgid": info.pgid, "launched": True}
        self._write(records)
        return info

    def recorded(self, pid: int) -> dict | None:
        return self._records().get(str(pid))

    def owned(self) -> list[ProcInfo]:
        """Live processes with exact evidence of this run (the harness and its parents excluded)."""
        mine = self._ancestors()
        out = []
        for p in self.lister():
            if p.pid in mine:
                continue
            if f"{TOKEN_VAR}={self.token}" in _words(p.text):
                out.append(p)
            elif has_mark(p, self.token):
                full = self.reader(p.pid)
                if full and self.evidence(full):
                    out.append(full)
        return out

    def mentions(self) -> list[ProcInfo]:
        """Live processes that merely mention the runtime folder: reported as leftovers, never signalled."""
        mine, needles = self._ancestors(), {str(self.root), str(self.root).replace("/private/var/", "/var/", 1)}
        return [p for p in self.lister() if p.pid not in mine and any(n in p.text for n in needles)]

    # -- signals -----------------------------------------------------------------------------------
    def signal(self, pid: int, sig: int) -> None:
        """Signal one recorded process after re-reading its start time and evidence."""
        rec = self.recorded(pid)
        if rec is None:
            raise OwnershipError(f"pid {pid} was never recorded as this run's; not signalling it")
        info = self.reader(pid)
        if info is None:
            return  # already gone: nothing to signal
        if info.start != rec["start"]:
            raise OwnershipError(f"pid {pid} was reused (start {rec['start']!r} is now {info.start!r}); "
                                 "not signalling it")
        if pid in self._ancestors() or not self.evidence(info):
            raise OwnershipError(f"pid {pid} no longer carries this run's evidence; not signalling it")
        self._kill(pid, sig)

    def signal_group(self, leader: int, sig: int) -> None:
        """Signal the process group the harness created (its leader was recorded at launch)."""
        rec = self.recorded(leader)
        if rec is None or rec.get("role") != "group-leader" or rec.get("pgid") != leader:
            raise OwnershipError(f"pid {leader} is not a group leader recorded at launch; not signalling")
        info = self.reader(leader)
        if info is not None and (info.start != rec["start"] or info.pgid != leader):
            raise OwnershipError(f"group leader {leader} was reused; not signalling")
        members = [p for p in self.lister() if p.pgid == leader]
        if not members:
            return
        mine = self._ancestors()
        for p in members:
            is_leader = p.pid == leader and p.start == rec["start"]
            if p.pid in mine or not (is_leader or f"{TOKEN_VAR}={self.token}" in _words(p.text)):
                raise OwnershipError(f"process group {leader} holds pid {p.pid} without this run's evidence")
        self._killpg(leader, sig)


SIGNALS = {"TERM": _signal.SIGTERM, "KILL": _signal.SIGKILL, "INT": _signal.SIGINT}
