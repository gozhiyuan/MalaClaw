"""Which processes still refer to an isolated runtime: observation only. Nothing here sends a signal.

The harness signals only its own direct children, through their `Popen` handles (see `runtime.keeper_main`).
Everything else stops through the runtime's own `worker-stop`, by deleting the lease files the fakes hold, or by
exiting on its own. Teardown then uses `Observer.leftovers()` to confirm that nothing is left. Anything still
alive is reported with its PID and command, and teardown fails closed: the directory is kept, nothing is killed.

A process counts as a leftover when its command line or visible environment contains the run token or the
runtime directory, or when its working directory is inside that directory. Reporting too much is harmless,
because nothing is ever signalled on the strength of it. A process-table or working-directory query that fails
or comes back incomplete raises `ScanError`: an unreadable table is never taken to mean "nothing left".
"""
from __future__ import annotations

import os
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

TOKEN_VAR = "MALACLAW_ISO_TOKEN"
SLEEPER_MARK = "malaclaw-fake-sleeper"


class ScanError(RuntimeError):
    """The process table could not be read completely; no conclusion may be drawn from it."""


@dataclass(frozen=True)
class ProcInfo:
    pid: int
    ppid: int
    pgid: int
    start: str  # `ps -o lstart`
    text: str  # command line, followed by the environment when the OS shows it
    cwd: str | None = None


def _parse(line: str) -> ProcInfo | None:
    parts = line.split(None, 8)
    if len(parts) < 8 or not all(p.isdigit() for p in parts[:3]):
        return None
    pid, ppid, pgid = (int(p) for p in parts[:3])
    return ProcInfo(pid, ppid, pgid, " ".join(parts[3:8]), parts[8] if len(parts) > 8 else "")


def _run(argv: list[str]) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(argv, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise ScanError(f"{argv[0]} could not run: {e}") from e


PS_FIELDS = "pid=,ppid=,pgid=,lstart=,command="


def list_procs(run: Callable[[list[str]], subprocess.CompletedProcess] = _run) -> list[ProcInfo]:
    """Every process, with its environment where the OS shows it; raise ScanError unless the table is whole."""
    p = run(["ps", "-A", "-E", "-ww", "-o", PS_FIELDS])
    if p.returncode != 0 or p.stderr.strip():
        raise ScanError(f"ps failed (exit {p.returncode}): {p.stderr.strip()[:200]}")
    procs, bad = [], []
    for line in p.stdout.splitlines():
        if not line.strip():
            continue
        info = _parse(line)
        (procs.append(info) if info else bad.append(line))
    if bad:
        raise ScanError(f"ps printed {len(bad)} unparsable lines, e.g. {bad[0][:120]!r}")
    pids = {q.pid for q in procs}
    if os.getpid() not in pids or 1 not in pids:
        raise ScanError("the process table is incomplete (it lacks this process or pid 1)")
    return procs


def read_proc(pid: int, run: Callable[[list[str]], subprocess.CompletedProcess] = _run) -> ProcInfo | None:
    """One process now, or None when it does not exist; raise ScanError when the query itself failed."""
    p = run(["ps", "-E", "-ww", "-o", PS_FIELDS, "-p", str(pid)])
    if p.returncode != 0:
        if not p.stdout.strip() and not p.stderr.strip():
            return None  # ps exits 1 with no output when the process does not exist
        raise ScanError(f"ps -p {pid} failed (exit {p.returncode}): {p.stderr.strip()[:200]}")
    info = _parse(p.stdout.strip())
    if info is None or info.pid != pid:
        raise ScanError(f"ps -p {pid} printed an unexpected line: {p.stdout.strip()[:120]!r}")
    return info


def list_cwds(run: Callable[[list[str]], subprocess.CompletedProcess] = _run) -> dict[int, str]:
    """Working directories of this user's processes (lsof); raise ScanError on any nonzero exit or error output,
    even when some rows (the caller's among them) were printed."""
    p = run(["lsof", "-n", "-a", "-u", str(os.getuid()), "-d", "cwd", "-Fpn"])
    cwds, pid = {}, None
    for line in p.stdout.splitlines():
        if line.startswith("p") and line[1:].isdigit():
            pid = int(line[1:])
        elif line.startswith("n") and pid is not None:
            cwds[pid] = line[1:]
    if p.returncode != 0 or p.stderr.strip():  # a partial answer is no answer, even if it lists some rows
        raise ScanError(f"lsof failed (exit {p.returncode}): {p.stderr.strip()[:200]}")
    if os.getpid() not in cwds:
        raise ScanError("lsof did not list this process's working directory")
    return cwds


def _variants(root: Path) -> set[str]:
    s = str(root)
    return {s, s.replace("/private/var/", "/var/", 1), s.replace("/private/tmp/", "/tmp/", 1)}


class Observer:
    """Report the processes that still refer to one runtime directory. Never signals."""

    def __init__(self, root: Path, token: str, *, lister: Callable[[], list[ProcInfo]] = list_procs,
                 cwds: Callable[[], dict[int, str]] = list_cwds, me: int | None = None):
        if not token or len(token) < 16:
            raise ValueError("a run token of at least 16 characters is required")
        self.root, self.token = Path(root), token
        self.lister, self.cwds = lister, cwds
        self.me = os.getpid() if me is None else me

    def _ancestors(self, procs: list[ProcInfo]) -> set[int]:
        rows = {p.pid: p.ppid for p in procs}
        seen, pid = set(), self.me
        while pid and pid not in seen:
            seen.add(pid)
            pid = rows.get(pid, 0)
        return seen

    def leftovers(self) -> list[ProcInfo]:
        """Live processes (the observer and its parents excluded) that carry the token, mention the directory,
        or run inside it. Raises ScanError when either scan is incomplete."""
        procs = self.lister()
        cwds = self.cwds()
        mine = self._ancestors(procs)
        roots = _variants(self.root)
        needles = {self.token, *roots}
        out = []
        for p in procs:
            if p.pid in mine:
                continue
            cwd = cwds.get(p.pid)
            inside = cwd is not None and any(cwd == r or cwd.startswith(r + "/") for r in roots)
            if inside or any(n in p.text for n in needles):
                out.append(ProcInfo(p.pid, p.ppid, p.pgid, p.start, p.text, cwd))
        return out


def describe(procs: list[ProcInfo], width: int = 160) -> str:
    """PID and command of each process, for a leftover report (the environment part is cut)."""
    return "; ".join(f"pid {p.pid}: {p.text[:width]}" for p in procs)
