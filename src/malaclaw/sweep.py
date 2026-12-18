"""Observe-only process and open-handle inventory for Orca attempts. Nothing here sends a signal.

While an attempt runs, a detached watcher polls the process table at a fixed interval and records the agent root
(its launch provenance: the Orca dispatch, the process id Orca reported and the start time seen at the first
poll), every descendant it sees, and the (device, inode) of every object in the attempt's folder. When the
attempt ends, a complete inventory is taken: the process table and every open handle on the machine that refers
to one of those objects (open files, working directories and memory mappings, matched by device and inode so
renamed files still count, and by path so unlinked files still count).

The result is one of:
- clean: no survivor observed. Containment is still unverified: a process this observer never saw (for example
  one started and detached between two polls with nothing left open in the folder) is not detected.
- known survivor: a recorded process is still alive, or something holds a handle into the folder.
- observation gap: anything unknown. A missed or late poll, missing provenance, a process-table or handle scan
  that failed, was denied, timed out, was cut short or is unsupported on this platform, or a process id seen
  with a different start time than recorded.

Observation feeds quarantine, never cleanup. The process table is parsed strictly (the `ps` state column with the
same parser `accept` uses); a line that does not parse is an error, never skipped.
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import subprocess
import sys
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable, Protocol

from .accept import PS_STATE

DEFAULT_INTERVAL = 5.0
SCAN_TIMEOUT = 60.0
MAX_OUTPUT = 32 << 20        # bytes of scanner output; more is treated as truncation
MAX_TREE_ENTRIES = 200_000   # objects recorded from one attempt folder
PS_ARGV = ["ps", "-A", "-o", "pid=,ppid=,lstart=,stat="]
LSOF_ARGV = ["lsof", "-n", "-P", "-F", "pfaDin"]  # every process, no +D pruning; warnings are not suppressed

GAP, SURVIVOR = "observation_gap", "known_survivor"


class ScanError(RuntimeError):
    """A scan could not be completed. Its result is unknown, and unknown quarantines."""


@dataclass(frozen=True)
class Proc:
    pid: int
    ppid: int
    start: str   # `ps -o lstart`, C locale
    stat: str

    @property
    def zombie(self) -> bool:
        return self.stat.startswith("Z")


@dataclass(frozen=True)
class OpenHandle:
    pid: int
    fd: str            # descriptor number, or cwd / txt / mem / rtd ...
    dev: int | None
    ino: int | None
    name: str
    access: str = ""   # r / w / u for descriptors; the permission string for Linux mappings


# -- parsing ---------------------------------------------------------------------------------------------------

def parse_ps(text: str, me: int | None = None) -> dict[int, Proc]:
    """Parse `ps -A -o pid=,ppid=,lstart=,stat=` output. Every line must parse; nothing is skipped."""
    rows: dict[int, Proc] = {}
    for n, line in enumerate(text.splitlines(), 1):
        parts = line.split()
        if len(parts) != 8 or not parts[0].isdigit() or not parts[1].isdigit():
            raise ScanError(f"process table line {n} does not parse: {line[:120]!r}")
        start = " ".join(parts[2:7])
        try:
            time.strptime(start, "%a %b %d %H:%M:%S %Y")
        except ValueError:
            raise ScanError(f"process table line {n} has no valid start time: {line[:120]!r}") from None
        if not PS_STATE.fullmatch(parts[7]):
            raise ScanError(f"process table line {n} has no valid state: {line[:120]!r}")
        pid = int(parts[0])
        if pid in rows:
            raise ScanError(f"process {pid} appears twice in the process table")
        rows[pid] = Proc(pid, int(parts[1]), start, parts[7])
    if 1 not in rows or (me is not None and me not in rows):
        raise ScanError("the process table is incomplete (it lacks pid 1 or this process)")
    return rows


def parse_lsof(text: str) -> list[OpenHandle]:
    """Parse `lsof -F pfaDin` output strictly: an unknown field, or a field outside a process or file set, is an
    error."""
    out: list[OpenHandle] = []
    pid: int | None = None
    cur: dict | None = None

    def flush():
        if cur is not None:
            try:
                dev = int(cur["D"], 16) if "D" in cur else None
                ino = int(cur["i"]) if "i" in cur else None
            except ValueError:
                raise ScanError(f"lsof printed an unreadable device or inode for pid {pid}: {cur}") from None
            out.append(OpenHandle(pid, cur["f"], dev, ino, cur.get("n", ""), cur.get("a", "")))

    for n, line in enumerate(text.splitlines(), 1):
        if not line:
            raise ScanError(f"lsof line {n} is empty")
        tag, val = line[0], line[1:]
        if tag == "p":
            flush()
            if not val.isdigit():
                raise ScanError(f"lsof line {n} has no valid pid: {line[:120]!r}")
            pid, cur = int(val), None
        elif tag == "f":
            flush()
            if pid is None:
                raise ScanError(f"lsof line {n} names a file before any process")
            cur = {"f": val}
        elif tag in "aDin":
            if cur is None:
                raise ScanError(f"lsof line {n} has a field outside a file set: {line[:120]!r}")
            cur[tag] = val
        else:
            raise ScanError(f"lsof line {n} has an unexpected field {tag!r}")
    flush()
    return out


def parse_maps(pid: int, text: str) -> list[OpenHandle]:
    """File-backed mappings from a Linux /proc/<pid>/maps."""
    out = []
    for n, line in enumerate(text.splitlines(), 1):
        parts = line.split(None, 5)
        if len(parts) < 5:
            raise ScanError(f"/proc/{pid}/maps line {n} does not parse: {line[:120]!r}")
        perms, dev, ino = parts[1], parts[3], parts[4]
        try:
            major, minor = (int(x, 16) for x in dev.split(":"))
            inode = int(ino)
        except ValueError:
            raise ScanError(f"/proc/{pid}/maps line {n} does not parse: {line[:120]!r}") from None
        if inode:
            out.append(OpenHandle(pid, "mem", os.makedev(major, minor), inode, parts[5] if len(parts) > 5 else "",
                                  perms))
    return out


# -- scanners ----------------------------------------------------------------------------------------------------

def _run(argv: list[str]) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(argv, capture_output=True, stdin=subprocess.DEVNULL, timeout=SCAN_TIMEOUT,
                              env={**os.environ, "LC_ALL": "C"})
    except subprocess.TimeoutExpired as e:
        raise ScanError(f"{argv[0]} timed out after {e.timeout}s") from e
    except OSError as e:
        raise ScanError(f"{argv[0]} could not run: {e}") from e


def _text(p: subprocess.CompletedProcess, what: str) -> str:
    """Scanner output, refusing a nonzero exit, any error output (permission warnings included) and oversize
    output."""
    err = p.stderr.decode("utf-8", "replace").strip() if isinstance(p.stderr, bytes) else (p.stderr or "").strip()
    if p.returncode != 0 or err:
        raise ScanError(f"{what} failed (exit {p.returncode}): {err[:200] or 'no detail'}")
    raw = p.stdout if isinstance(p.stdout, bytes) else (p.stdout or "").encode()
    if len(raw) > MAX_OUTPUT:
        raise ScanError(f"{what} printed more than {MAX_OUTPUT} bytes; treated as truncated")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise ScanError(f"{what} printed undecodable output") from e


class Scanner(Protocol):
    def processes(self) -> dict[int, Proc]: ...

    def handles(self) -> list[OpenHandle]: ...


class SystemScanner:
    """`ps` for processes; `lsof` on macOS and /proc on Linux for handles. Anything else is unsupported."""

    def __init__(self, run: Callable[[list[str]], subprocess.CompletedProcess] = _run,
                 platform: str | None = None, proc_root: Path = Path("/proc")):
        self.run, self.platform, self.proc_root = run, platform or sys.platform, proc_root

    def processes(self) -> dict[int, Proc]:
        if not (self.platform == "darwin" or self.platform.startswith("linux")):
            raise ScanError(f"unsupported platform: {self.platform}")
        return parse_ps(_text(self.run(PS_ARGV), "ps"), me=os.getpid())

    def handles(self) -> list[OpenHandle]:
        if self.platform == "darwin":
            return parse_lsof(_text(self.run(LSOF_ARGV), "lsof"))
        if self.platform.startswith("linux"):
            return proc_handles(self.proc_root)
        raise ScanError(f"unsupported platform: {self.platform}")


def proc_handles(root: Path) -> list[OpenHandle]:
    """Every descriptor, working directory and file mapping under a Linux /proc. A process that exits during the
    scan is skipped; any permission error is unknown."""
    out: list[OpenHandle] = []
    try:
        pids = [e for e in os.listdir(root) if e.isdigit()]
    except OSError as e:
        raise ScanError(f"cannot list {root}: {e}") from e
    for entry in pids:
        base, pid = root / entry, int(entry)
        try:
            for fd in os.listdir(base / "fd"):
                try:
                    st = os.stat(base / "fd" / fd)
                    name = os.readlink(base / "fd" / fd)
                except FileNotFoundError:
                    continue
                out.append(OpenHandle(pid, fd, st.st_dev, st.st_ino, name))
            for link in ("cwd", "root"):
                try:
                    st = os.stat(base / link)
                    out.append(OpenHandle(pid, link, st.st_dev, st.st_ino, os.readlink(base / link)))
                except FileNotFoundError:
                    continue
            with open(base / "maps", "rb") as f:
                raw = f.read(MAX_OUTPUT + 1)
            if len(raw) > MAX_OUTPUT:
                raise ScanError(f"/proc/{pid}/maps is larger than {MAX_OUTPUT} bytes; treated as truncated")
            out += parse_maps(pid, raw.decode("utf-8", "replace"))
        except FileNotFoundError:
            continue  # exited while being scanned
        except PermissionError as e:
            raise ScanError(f"permission denied reading /proc/{pid}: {e}") from e
        except OSError as e:
            raise ScanError(f"cannot read /proc/{pid}: {e}") from e
    return out


def default_scanner() -> Scanner:
    return SystemScanner()


# -- folder objects ----------------------------------------------------------------------------------------------

def folder_objects(root: Path) -> set[tuple[int, int]]:
    """(device, inode) of the folder and everything in it, without following symlinks. Bounded."""
    found: set[tuple[int, int]] = set()
    try:
        st = os.lstat(root)
    except OSError as e:
        raise ScanError(f"cannot read the attempt folder {root}: {e}") from e
    if not stat.S_ISDIR(st.st_mode):
        raise ScanError(f"the attempt folder {root} is not a directory")
    found.add((st.st_dev, st.st_ino))
    stack = [root]
    while stack:
        d = stack.pop()
        try:
            with os.scandir(d) as it:
                for e in it:
                    s = e.stat(follow_symlinks=False)
                    found.add((s.st_dev, s.st_ino))
                    if len(found) > MAX_TREE_ENTRIES:
                        raise ScanError(f"the attempt folder has more than {MAX_TREE_ENTRIES} entries")
                    if stat.S_ISDIR(s.st_mode):
                        stack.append(Path(e.path))
        except FileNotFoundError:
            continue  # removed while being listed; its inode was recorded when seen
        except OSError as e:
            raise ScanError(f"cannot list {d}: {e}") from e
    return found


def path_variants(p: Path) -> set[str]:
    s = str(p)
    out = {s, os.path.realpath(s)}
    for a, b in (("/private/var/", "/var/"), ("/private/tmp/", "/tmp/")):
        out |= {v.replace(a, b, 1) for v in list(out)} | {v.replace(b, a, 1) for v in list(out)}
    return out


# -- observation records -----------------------------------------------------------------------------------------

@dataclass
class Record:
    attempt_id: str
    interval: float
    root: dict | None            # {"dispatch", "pid", "start"}
    tracked: dict[str, str]      # pid -> start time, every process with the attempt's provenance
    objects: list[list[int]]     # [device, inode] seen in the attempt folder
    gaps: list[str]
    notes: list[str]             # diagnostic only, never provenance
    first_poll_at: float | None
    last_poll_at: float | None
    polls: int

    @classmethod
    def load(cls, c, attempt_id: str) -> "Record | None":
        r = c.execute("SELECT * FROM observations WHERE attempt_id=?", (attempt_id,)).fetchone()
        if r is None:
            return None
        return cls(attempt_id, r["interval"], json.loads(r["root_json"]) if r["root_json"] else None,
                   json.loads(r["tracked_json"]), json.loads(r["objects_json"]), json.loads(r["gaps_json"]),
                   json.loads(r["notes_json"]), r["first_poll_at"], r["last_poll_at"], r["polls"])

    def save(self, c) -> None:
        c.execute("INSERT OR REPLACE INTO observations VALUES(?,?,?,?,?,?,?,?,?,?)",
                  (self.attempt_id, self.interval, json.dumps(self.root) if self.root else None,
                   json.dumps(self.tracked, sort_keys=True), json.dumps(sorted(self.objects)),
                   json.dumps(self.gaps), json.dumps(self.notes), self.first_poll_at, self.last_poll_at,
                   self.polls))

    def gap(self, why: str) -> None:
        if why not in self.gaps:
            self.gaps.append(why)


def begin(store, attempt_id: str, dispatch: str, pid: int | None, interval: float) -> None:
    """Record the agent root's launch provenance. Without a process id from Orca, provenance is missing."""
    with store.tx() as c:
        rec = Record(attempt_id, interval, {"dispatch": dispatch, "pid": pid, "start": None}, {}, [], [], [],
                     None, None, 0)
        if pid is None:
            rec.gap(f"missing_provenance: Orca reported no agent process id for dispatch {dispatch}")
        rec.save(c)


def _descendants(procs: dict[int, Proc], tracked: dict[str, str]) -> dict[str, str]:
    """Tracked processes plus every live process whose parent is a live tracked process, to a fixpoint."""
    live = {int(p) for p, s in tracked.items() if int(p) in procs and procs[int(p)].start == s}
    out = dict(tracked)
    grew = True
    while grew:
        grew = False
        for p in procs.values():
            if p.ppid in live and p.pid not in live and str(p.pid) not in out:
                out[str(p.pid)] = p.start
                live.add(p.pid)
                grew = True
    return out


def _poll(rec: Record, scanner: Scanner, folder: Path, now: float) -> dict[int, Proc] | None:
    if rec.last_poll_at is not None and now - rec.last_poll_at > 2 * rec.interval:
        rec.gap(f"missed_poll: {now - rec.last_poll_at:.1f}s since the last poll (limit {2 * rec.interval:.1f}s)")
    procs = None
    try:
        procs = scanner.processes()
    except ScanError as e:
        rec.gap(f"process_scan_failed: {e}")
    if procs is not None and rec.root and rec.root.get("pid") is not None:
        pid = rec.root["pid"]
        if rec.root.get("start") is None:
            p = procs.get(pid)
            if p is None or p.zombie:
                rec.gap(f"root_not_observed: agent process {pid} was not alive at the first poll, so its "
                        "descendants could not be followed")
            else:
                rec.root["start"] = p.start
                rec.tracked[str(pid)] = p.start
        for spid, start in rec.tracked.items():
            p = procs.get(int(spid))
            if p is not None and p.start != start:
                rec.gap(f"conflicting_identity: pid {spid} now has start time {p.start!r}, recorded {start!r}")
        rec.tracked = _descendants(procs, rec.tracked)
    try:
        objs = {tuple(o) for o in rec.objects} | folder_objects(folder)
        rec.objects = [list(o) for o in sorted(objs)]
    except ScanError as e:
        rec.gap(f"folder_scan_failed: {e}")
    rec.first_poll_at = rec.first_poll_at or now
    rec.last_poll_at = now
    rec.polls += 1
    return procs


def poll(store, attempt_id: str, scanner: Scanner, folder: Path, now: Callable[[], float] = time.time) -> list[str]:
    """One observation poll. Returns the gaps recorded so far."""
    with store.tx() as c:
        rec = Record.load(c, attempt_id)
        if rec is None:
            return [f"missing_provenance: no observation record for attempt {attempt_id}"]
        _poll(rec, scanner, folder, now())
        rec.save(c)
        return list(rec.gaps)


@dataclass
class Inventory:
    cls: str | None                 # None (clean) | known_survivor | observation_gap
    reasons: list[str]
    evidence: dict
    containment: str = "unverified"

    @property
    def digest(self) -> str:
        return evidence_digest(self.evidence)


def evidence_digest(evidence: dict) -> str:
    return hashlib.sha256(json.dumps(evidence, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _hits(handles: list[OpenHandle], objects: set[tuple[int, int]], folders: list[Path],
          me: int) -> list[OpenHandle]:
    prefixes = set().union(*(path_variants(f) for f in folders)) if folders else set()
    out = []
    for h in handles:
        if h.pid == me:
            continue
        by_inode = h.dev is not None and h.ino is not None and (h.dev, h.ino) in objects
        by_path = any(h.name == p or h.name.startswith(p + "/") for p in prefixes)
        if by_inode or by_path:
            out.append(h)
    return out


def scan_clean(scanner: Scanner, identities: dict[str, str], objects: set[tuple[int, int]], folders: list[Path],
               me: int | None = None) -> tuple[list[dict], list[dict], list[str]]:
    """(survivors, handles, gaps) for a complete inventory: which recorded identities are alive, which handles
    refer to the folder's objects, and what could not be determined."""
    me = os.getpid() if me is None else me
    gaps: list[str] = []
    try:
        procs = scanner.processes()
        handles = scanner.handles()
    except ScanError as e:
        return [], [], [f"inventory_incomplete: {e}"]
    survivors = [{"pid": int(p), "start": s} for p, s in sorted(identities.items())
                 if int(p) in procs and procs[int(p)].start == s and not procs[int(p)].zombie]
    hits = []
    for h in _hits(handles, objects, folders, me):
        holder = procs.get(h.pid)
        row = {**asdict(h), "holder_start": holder.start if holder else None}
        hits.append(row)
        if holder is None:
            gaps.append(f"handle_holder_unknown: pid {h.pid} holds {h.name!r} but is not in the process table")
        elif not any(s["pid"] == h.pid and s["start"] == holder.start for s in survivors):
            survivors.append({"pid": h.pid, "start": holder.start, "via": "handle"})
    return survivors, hits, gaps


def inventory(store, attempt_id: str, scanner: Scanner, folders: list[Path],
              now: Callable[[], float] = time.time) -> Inventory:
    """The complete end-of-attempt inventory: a final poll, then processes and handles. Never signals."""
    t = now()
    with store.tx() as c:
        rec = Record.load(c, attempt_id)
        if rec is None:
            rec = Record(attempt_id, DEFAULT_INTERVAL, None, {}, [], [], [], None, None, 0)
            rec.gap("missing_provenance: the attempt was never observed")
        for folder in folders[:1]:
            _poll(rec, scanner, folder, t)
        rec.save(c)
    objects = {tuple(o) for o in rec.objects}
    survivors, hits, gaps = scan_clean(scanner, rec.tracked, objects, folders)
    notes = [f"cwd: pid {h['pid']} works in {h['name']}" for h in hits if h["fd"] == "cwd"]
    all_gaps = rec.gaps + [g for g in gaps if g not in rec.gaps]
    cls = GAP if all_gaps else SURVIVOR if (survivors or hits) else None
    reasons = list(all_gaps) + [f"survivor: pid {s['pid']} (started {s['start']})" for s in survivors] \
        + [f"open handle: pid {h['pid']} {h['fd']} {h['name']}" for h in hits]
    evidence = {"attempt_id": attempt_id, "root": rec.root, "tracked": rec.tracked, "survivors": survivors,
                "handles": hits, "gaps": all_gaps, "notes": rec.notes + notes, "polls": rec.polls,
                "first_poll_at": rec.first_poll_at, "last_poll_at": rec.last_poll_at, "scanned_at": t,
                "folders": [str(f) for f in folders], "platform": sys.platform, "containment": "unverified"}
    return Inventory(cls, reasons, evidence)


# -- watcher -----------------------------------------------------------------------------------------------------

def spawn_watcher(home, attempt_id: str) -> None:
    """Start the detached observer for one attempt. It only reads the process table and the folder.

    It runs from $MALACLAW_HOME with `-P` and without PYTHONPATH, so nothing in the caller's working directory
    (often a worktree a worker can write) is importable by it."""
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    subprocess.Popen([sys.executable, "-P", "-m", "malaclaw.sweep", "watch", attempt_id], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     cwd=str(home.root), env={**env, "MALACLAW_HOME": str(home.root)}, close_fds=True)


def watch(store, attempt_id: str, scanner: Scanner | None = None, sleep: Callable[[float], None] = time.sleep,
          now: Callable[[], float] = time.time) -> None:
    scanner = scanner or default_scanner()
    while True:
        a = store.get_attempt(attempt_id)
        if a is None or a["phase"] != "running" or not a["workdir"]:
            return
        with store.read() as c:
            rec = Record.load(c, attempt_id)
        if rec is None:
            return
        poll(store, attempt_id, scanner, Path(a["workdir"]), now)
        sleep(rec.interval)


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[0] != "watch":
        print("usage: python -m malaclaw.sweep watch ATTEMPT", file=sys.stderr)
        return 2
    from .home import get_home
    from .store import Store

    watch(Store(get_home()), argv[1])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
