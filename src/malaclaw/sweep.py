"""Observe-only process and open-handle inventory for Orca attempts. Nothing here sends a signal.

Launch provenance. Orca sets ORCA_TERMINAL_HANDLE in each worker terminal's environment, and its receipts name the
dispatch's terminal handle. The agent root is the process whose marker equals that handle (one terminal per
attempt, never reused). The marker proves the root only: macOS withholds the environment of platform binaries
(/bin/sh, /bin/zsh, ...) from other processes, so shell descendants are linked by other signals instead:
- the parent chain, while a descendant is still attached;
- the root's controlling terminal: a process on it that started after the attempt began is attempt-owned, even
  after it is reparented;
- process groups and sessions: those of every attempt-owned process are recorded, and any later process in one
  of them is attempt-owned.
Environments are read in memory only to extract the marker (KERN_PROCARGS2 on macOS, /proc/<pid>/environ on
Linux, both bounded). Nothing else from an environment is kept, logged, stored or put into an error.

From the write-ahead record (before worker-start is sent) until the attempt ends or is quarantined, a detached
watcher polls every second and records the root, every attempt-owned process with its group and session, and the
(device, inode) of every object in the attempt's folder. Until the reply names the terminal handle, polls buffer
this user's processes that started after the send (parents, groups, sessions and the digest of the marker, never
its value) and link them once the handle is known. The first poll is measured from the send. When the attempt
ends, a complete inventory is taken: the owned processes by every signal above (and the marker, for processes
whose environment is readable), and every open handle on the machine that refers to one of those objects (open
files, working directories and memory mappings, matched by device and inode so renamed files still count, and
by path so unlinked files still count).

The result is one of:
- clean: no survivor observed. Containment is still unverified: a descendant that starts a new session or
  daemonises between two polls, and holds nothing open in the folder, is not detected.
- known survivor: an attempt-owned process is still alive, or something holds a handle into the folder.
- observation gap: anything unknown. A missed or late poll (the first one included); no terminal handle, a
  reused one, or no process carrying its marker; a root without a single controlling terminal; a terminal, process group or session
  shared with an older process or another open attempt; a process-table, handle or folder scan that failed, was
  denied, timed out, was cut short or is unsupported on this platform; a process id seen with a different start
  time than recorded.

Observation feeds quarantine, never cleanup. The process table is parsed strictly (the `ps` state column with the
same parser `accept` uses); a line that does not parse is an error, never skipped.
"""

from __future__ import annotations

import ctypes
import dataclasses
import functools
import hashlib
import json
import math
import os
import re
import stat
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Callable, Iterable, Protocol

from .accept import PS_STATE, UNKNOWN_STATE

DEFAULT_INTERVAL = 1.0
SCAN_TIMEOUT = 60.0
MAX_OUTPUT = 32 << 20        # bytes of scanner output; more is treated as truncation
MAX_TREE_ENTRIES = 200_000   # objects recorded from one attempt folder
WATCH_AFTER_DEADLINE = 6 * 3600  # a watcher of an attempt nobody collects stops this long after its deadline
MAX_ENV_BYTES = 4 << 20      # one process's argument and environment block; more is unreadable
MAX_PENDING = 10_000         # processes buffered before the terminal handle is known; more is a gap
# An attempt is observed from the write-ahead record (before worker-start is sent) until it ends or is quarantined.
OBSERVED_PHASES = ("dispatching", "uncertain", "running")
PS_ARGV = ["ps", "-A", "-o", "pid=,ppid=,pgid=,uid=,tty=,lstart=,stat="]
LSTART = "%a %b %d %H:%M:%S %Y"
NO_TTY = {"??", "?", "-"}
# The marker Orca sets in each terminal's environment; its value is the terminal's handle. Only this key is ever
# extracted from an environment, and only a value shaped like a handle is kept.
MARKER_KEY = "ORCA_TERMINAL_HANDLE"
HANDLE_RE = re.compile(r"[A-Za-z0-9._:-]{1,256}")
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
    pgid: int = 0
    sid: int = 0
    tty: str = ""   # controlling terminal name; empty when there is none
    uid: int = -1

    @property
    def zombie(self) -> bool:
        return self.stat.startswith("Z")

    @property
    def started(self) -> float:
        return _epoch(self.start)


@functools.lru_cache(maxsize=65536)
def _epoch(start: str) -> float:
    return time.mktime(time.strptime(start, LSTART))


@dataclass(frozen=True)
class MarkerRead:
    """What one process's environment says about the marker. `readable` is False when the environment could not
    be read at all (permissions, a platform binary whose environment the OS withholds, a failed or oversized
    read, or an ambiguous marker). The environment itself is never kept."""
    readable: bool
    value: str | None = None


UNREADABLE = MarkerRead(False)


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
    """Parse `ps -A -o pid=,ppid=,pgid=,uid=,tty=,lstart=,stat=` output. Every line must parse; nothing is
    skipped. Session ids are not part of it (macOS `ps` cannot print them); the scanner adds them."""
    rows: dict[int, Proc] = {}
    for n, line in enumerate(text.splitlines(), 1):
        parts = line.split()
        if len(parts) != 11 or not all(x.isdigit() for x in parts[:4]):
            raise ScanError(f"process table line {n} does not parse: {line[:120]!r}")
        start = " ".join(parts[5:10])
        try:
            time.strptime(start, LSTART)
        except ValueError:
            raise ScanError(f"process table line {n} has no valid start time: {line[:120]!r}") from None
        # `?` (with the usual flags, e.g. `?E` while exiting) is how ps reports a process whose run state it could
        # not read at that instant. Its identity columns are complete, so it is kept and treated as alive;
        # anything else that is not a state is an error.
        if not (PS_STATE.fullmatch(parts[10]) or UNKNOWN_STATE.fullmatch(parts[10])):
            raise ScanError(f"process table line {n} has no valid state: {line[:120]!r}")
        pid = int(parts[0])
        if pid in rows:
            raise ScanError(f"process {pid} appears twice in the process table")
        tty = "" if parts[4] in NO_TTY else parts[4]
        rows[pid] = Proc(pid, int(parts[1]), start, parts[10], pgid=int(parts[2]), uid=int(parts[3]), tty=tty)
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

    def marker(self, pid: int) -> MarkerRead: ...


# -- environment markers -----------------------------------------------------------------------------------------
# These functions see environment blocks, which hold credentials. They look only at the marker entry, return
# nothing else, never raise with any of the block's content, and never log it.

def marker_from_entries(entries: Iterable[bytes]) -> MarkerRead:
    """The marker from `NAME=value` environment entries. No entries is unreadable; a repeated marker is
    ambiguous and unreadable; a value that is not shaped like a handle reads as no marker."""
    key = MARKER_KEY.encode() + b"="
    found, count, any_entry = None, 0, False
    for entry in entries:
        if not entry:
            continue
        any_entry = True
        if entry.startswith(key):
            count += 1
            found = entry[len(key):]
    if not any_entry or count > 1:
        return UNREADABLE
    if found is None:
        return MarkerRead(True)
    try:
        value = found.decode("ascii")
    except UnicodeDecodeError:
        return MarkerRead(True)
    return MarkerRead(True, value) if HANDLE_RE.fullmatch(value) else MarkerRead(True)


def marker_from_procargs(raw: bytes) -> MarkerRead:
    """The marker from a macOS KERN_PROCARGS2 block: argc (int32), the executable path, NUL padding, argc
    argument strings, then the environment strings up to the first empty one. Arguments are skipped by count,
    so an argument that looks like `NAME=value` is never read as environment."""
    if len(raw) < 4:
        return UNREADABLE
    argc = int.from_bytes(raw[:4], sys.byteorder, signed=True)
    body = raw[4:]
    end = body.find(b"\0")
    if argc < 0 or end < 0:
        return UNREADABLE
    while end < len(body) and body[end] == 0:
        end += 1
    parts = body[end:].split(b"\0")
    if len(parts) <= argc:
        return UNREADABLE
    env = []
    for entry in parts[argc:]:
        if not entry:
            break
        env.append(entry)
    return marker_from_entries(env)


def _darwin_marker(pid: int) -> MarkerRead:
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
        size = ctypes.c_size_t(0)
        if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or not 0 < size.value <= MAX_ENV_BYTES:
            return UNREADABLE
        buf = ctypes.create_string_buffer(size.value)
        try:
            if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
                return UNREADABLE
            return marker_from_procargs(buf.raw[:size.value])
        finally:
            ctypes.memset(buf, 0, len(buf))
    except Exception:  # noqa: BLE001 - nothing from the block may surface, not even in an exception
        return UNREADABLE


def _linux_marker(pid: int, proc_root: Path) -> MarkerRead:
    try:
        with open(proc_root / str(pid) / "environ", "rb") as f:
            raw = f.read(MAX_ENV_BYTES + 1)
        if len(raw) > MAX_ENV_BYTES:
            return UNREADABLE
        return marker_from_entries(raw.split(b"\0"))
    except Exception:  # noqa: BLE001 - as above
        return UNREADABLE


class SystemScanner:
    """`ps` for processes; `lsof` on macOS and /proc on Linux for handles. Anything else is unsupported."""

    def __init__(self, run: Callable[[list[str]], subprocess.CompletedProcess] = _run,
                 platform: str | None = None, proc_root: Path = Path("/proc")):
        self.run, self.platform, self.proc_root = run, platform or sys.platform, proc_root

    def processes(self) -> dict[int, Proc]:
        if not (self.platform == "darwin" or self.platform.startswith("linux")):
            raise ScanError(f"unsupported platform: {self.platform}")
        me = os.getpid()
        rows = parse_ps(_text(self.run(PS_ARGV), "ps"), me=me)
        out = {}
        for pid, p in rows.items():
            try:
                sid = self.getsid(pid)
            except ProcessLookupError:
                if pid in (1, me):
                    raise ScanError(f"process {pid} has no session id") from None
                continue  # exited since the table was read
            except OSError as e:
                raise ScanError(f"cannot read the session of process {pid}: {e}") from e
            out[pid] = dataclasses.replace(p, sid=sid)
        return out

    getsid = staticmethod(os.getsid)

    def marker(self, pid: int) -> MarkerRead:
        if self.platform == "darwin":
            return _darwin_marker(pid)
        if self.platform.startswith("linux"):
            return _linux_marker(pid, self.proc_root)
        return UNREADABLE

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
    root: dict | None            # launch provenance, see begin()
    tracked: dict[str, str]      # pid -> start time, every process observed as attempt-owned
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

    def _owned_fields(self) -> dict:
        return {"root_json": json.dumps(self.root) if self.root else None,
                "tracked_json": json.dumps(self.tracked, sort_keys=True),
                "objects_json": json.dumps(sorted(self.objects)), "gaps_json": json.dumps(self.gaps)}

    def owned_digest(self) -> str:
        """A digest of what this record says the attempt owns (provenance, tracked processes, folder objects) and
        of its gaps; the same value owned_state() gives once it is saved."""
        return evidence_digest(self._owned_fields())

    def save(self, c) -> None:
        f = self._owned_fields()
        c.execute("INSERT OR REPLACE INTO observations VALUES(?,?,?,?,?,?,?,?,?,?)",
                  (self.attempt_id, self.interval, f["root_json"], f["tracked_json"], f["objects_json"],
                   f["gaps_json"], json.dumps(self.notes), self.first_poll_at, self.last_poll_at, self.polls))

    def gap(self, why: str) -> None:
        if why not in self.gaps:
            self.gaps.append(why)

    def note(self, what: str) -> None:
        if what not in self.notes:
            self.notes.append(what)


def gaps(c, attempt_id: str) -> list[str]:
    """Inside a transaction: the gaps recorded for an attempt so far (the observation's generation)."""
    r = c.execute("SELECT gaps_json FROM observations WHERE attempt_id=?", (attempt_id,)).fetchone()
    if r is None:
        return [f"missing_provenance: no observation record for attempt {attempt_id}"]
    return json.loads(r["gaps_json"])


def version(c, attempt_id: str) -> str | None:
    """Inside a transaction: a digest of the attempt's whole observation record, or None without one. Any poll that
    records something changes it."""
    r = c.execute("SELECT * FROM observations WHERE attempt_id=?", (attempt_id,)).fetchone()
    return None if r is None else evidence_digest({k: r[k] for k in r.keys()})


def owned_state(c, attempt_id: str) -> str | None:
    """Inside a transaction: a digest of what the observation says the attempt owns (its provenance, every tracked
    process, the folder's objects) and of its gaps, or None without a record. A poll that only confirms what is
    known leaves it unchanged; one that sees a newly owned process, or records a gap, changes it."""
    rec = Record.load(c, attempt_id)
    return None if rec is None else rec.owned_digest()


def phase(c, attempt_id: str) -> str | None:
    r = c.execute("SELECT phase FROM attempts WHERE id=?", (attempt_id,)).fetchone()
    return r["phase"] if r else None


def _open_records(c, attempt_id: str) -> list[Record]:
    """Observation records of other attempts that may still own processes: not ended, or quarantined and not
    settled."""
    rows = c.execute("SELECT o.attempt_id FROM observations o JOIN attempts a ON a.id=o.attempt_id "
                     "WHERE o.attempt_id!=? AND (a.phase!='ended' OR EXISTS (SELECT 1 FROM quarantines q "
                     "WHERE q.attempt_id=o.attempt_id AND q.cleared_at IS NULL))", (attempt_id,)).fetchall()
    return [r for r in (Record.load(c, row["attempt_id"]) for row in rows) if r is not None and r.root]


def prepare(c, attempt_id: str, began_at: float, interval: float) -> None:
    """Inside the write-ahead transaction, before worker-start is sent: open the attempt's observation. Until the
    reply names the terminal handle, polls buffer this user's processes that started after `began_at` (with the
    digest of their marker, never its value); attach() then links them to the agent root. The first poll is
    measured from `began_at`, the recorded send intent: a late one is a gap."""
    Record(attempt_id, interval, {"dispatch": None, "terminal": None, "began_at": began_at, "roots": {},
                                  "tty": None, "pgids": [], "sids": [], "pending": {},
                                  "from_send": True},
           {}, [], [], [], None, None, 0).save(c)


def attach(store, attempt_id: str, dispatch: str, terminal: str | None, began_at: float, interval: float,
           why: str | None = None, now: Callable[[], float] = time.time) -> bool:
    with store.tx() as c:
        return attach_in(c, attempt_id, dispatch, terminal, began_at, interval, why, now)


def attach_in(c, attempt_id: str, dispatch: str, terminal: str | None, began_at: float, interval: float,
              why: str | None = None, now: Callable[[], float] = time.time) -> bool:
    """Inside the transaction that makes the attempt `running`: name the dispatch and its terminal handle on the
    observation, and link what was buffered since the send. Without a prepared observation (an attempt recorded
    by an earlier version), observation begins only now, which is a gap when the start was sent more than two
    intervals ago. Nothing is written once the observation is closed (the attempt ended or is quarantined).
    True when an observation had been prepared (its watcher already runs)."""
    if phase(c, attempt_id) not in OBSERVED_PHASES:
        return True  # closed: never changed by a late attachment
    rec = Record.load(c, attempt_id)
    if rec is None or not rec.root or not rec.root.get("from_send"):
        begin_in(c, attempt_id, dispatch, terminal, began_at, interval, why)
        t = now()
        if t - began_at > 2 * interval:
            rec = Record.load(c, attempt_id)
            rec.gap(f"late_first_observation: observation began at adoption, {t - began_at:.1f}s after the "
                    f"start was sent (limit {2 * interval:.1f}s)")
            rec.save(c)
        return False
    prov = rec.root
    if prov.get("dispatch") is not None:
        return True  # already attached
    prov["dispatch"], prov["terminal"] = dispatch, terminal
    if terminal is None:
        rec.gap(f"missing_provenance: no single terminal handle for dispatch {dispatch}"
                + (f" ({why})" if why else ""))
        prov.pop("pending", None)
    else:
        _reused(c, rec, terminal)
        _link_pending(rec)
    rec.save(c)
    return True


def close_in(c, attempt_id: str) -> None:
    """Inside the transaction that quarantines or ends the attempt: drop what the buffer still holds about
    processes never linked to it (unrelated processes of the same user). What was linked stays recorded."""
    rec = Record.load(c, attempt_id)
    if rec is not None and rec.root and "pending" in rec.root:
        rec.root.pop("pending")
        rec.save(c)


def _reused(c, rec: Record, terminal: str) -> None:
    for row in c.execute("SELECT attempt_id, root_json FROM observations WHERE attempt_id!=?",
                         (rec.attempt_id,)).fetchall():
        if row["root_json"] and json.loads(row["root_json"]).get("terminal") == terminal:
            rec.gap(f"terminal_reused: terminal {terminal} already belonged to attempt {row['attempt_id']}")


def _marker_digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


UNREAD = "?"  # a buffered marker that could not be read yet (read again while the process lives)


def _buffer(rec: Record, procs: dict[int, Proc], scanner: Scanner, me: int) -> None:
    """Keep this user's processes that started after the attempt began, every parent, process group and session
    seen for each, its terminal, and the digest of its marker. New ones are added only until the handle is known;
    the relationships of those already kept are updated, and a marker that could not be read is read again, until
    the agent root is linked or the observation closes."""
    pending, began, uid = rec.root["pending"], rec.root["began_at"], os.getuid()
    adding = rec.root.get("terminal") is None and rec.root.get("dispatch") is None
    for p in procs.values():
        if p.pid in (1, me) or p.zombie or p.uid not in (-1, uid) or not _after(p, began):
            continue
        key = f"{p.pid}|{p.start}"
        e = pending.get(key)
        if e is None:
            if not adding:
                continue
            if len(pending) >= MAX_PENDING:
                # processes went unrecorded while nothing linked them: a later scan cannot answer that
                rec.gap(f"buffer_overflow: more than {MAX_PENDING} processes started before the terminal handle "
                        "was known, so some were never recorded")
                return
            e = pending[key] = {"ppids": [], "pgids": [], "sids": [], "tty": p.tty, "marker": UNREAD}
        if e["marker"] == UNREAD:
            read = scanner.marker(p.pid)
            if read.readable:
                e["marker"] = _marker_digest(read.value) if read.value is not None else None
        for field, value in (("ppids", p.ppid), ("pgids", p.pgid), ("sids", p.sid)):
            if value not in e[field]:
                e[field].append(value)


def _link_pending(rec: Record) -> None:
    """Once the handle is known: the buffered processes whose marker digest matches (or that are the root already
    found by its marker) are the agent root; every buffered process with a linked parent that started no later
    than it is linked too, to a fixpoint. Linked processes are tracked, with their process groups, sessions and
    the root's terminal. While no root is found the buffer is kept, so a marker read later can still link it."""
    prov = rec.root
    pending, terminal = prov.get("pending"), prov.get("terminal")
    if pending is None or terminal is None:
        return
    want = _marker_digest(terminal)
    entries = {k: (int(k.split("|", 1)[0]), k.split("|", 1)[1], e) for k, e in pending.items()}
    known = {f"{pid}|{start}" for pid, start in (prov.get("roots") or {}).items()}
    roots = {k for k, (_pid, _start, e) in entries.items() if e["marker"] == want or k in known}
    if not roots:
        if prov.get("roots"):
            prov.pop("pending")  # the root was never buffered: nothing buffered can lead to it
        return
    linked = set(roots)
    changed = True
    while changed:
        changed = False
        starts = {pid: _epoch(start) for k, (pid, start, _e) in entries.items() if k in linked}
        for k, (pid, start, e) in entries.items():
            if k not in linked and any(pp in starts and starts[pp] <= _epoch(start) for pp in e["ppids"]):
                linked.add(k)
                changed = True
    if not prov.get("roots"):
        prov["roots"] = {str(entries[k][0]): entries[k][1] for k in sorted(roots)}
        ttys = {entries[k][2]["tty"] for k in roots}
        if len(ttys) != 1 or not next(iter(ttys)):
            rec.gap(f"root_terminal_unknown: the agent root has {'no terminal' if ttys == {''} else 'several'} "
                    "controlling terminal(s), so its detached descendants cannot be followed")
        else:
            prov["tty"] = next(iter(ttys))
    for k in sorted(linked):
        pid, start, e = entries[k]
        rec.tracked.setdefault(str(pid), start)
        for field in ("pgids", "sids"):
            prov[field] = sorted({*prov[field], *(v for v in e[field] if v > 1)})
    prov.pop("pending")  # every buffered relationship that leads to the root is linked; the rest is unrelated


def begin(store, attempt_id: str, dispatch: str, terminal: str | None, began_at: float, interval: float,
          why: str | None = None) -> None:
    with store.tx() as c:
        begin_in(c, attempt_id, dispatch, terminal, began_at, interval, why)


def begin_in(c, attempt_id: str, dispatch: str, terminal: str | None, began_at: float, interval: float,
             why: str | None = None) -> None:
    """Record the attempt's launch provenance: the dispatch, its terminal handle (from Orca's receipts) and when
    the attempt began. The agent root is found later, by the marker that equals the handle. Without a handle, or
    with one another attempt already used (one terminal per attempt, never reused), provenance is a gap."""
    rec = Record(attempt_id, interval, {"dispatch": dispatch, "terminal": terminal, "began_at": began_at,
                                        "roots": {}, "tty": None, "pgids": [], "sids": []},
                 {}, [], [], [], None, None, 0)
    if terminal is None:
        rec.gap(f"missing_provenance: no single terminal handle for dispatch {dispatch}"
                + (f" ({why})" if why else ""))
    else:
        _reused(c, rec, terminal)
    rec.save(c)


def _after(p: Proc, began: float) -> bool:
    """Started at or after the attempt began (start times have one-second resolution)."""
    return p.started >= math.floor(began)


def owned(procs: dict[int, Proc], prov: dict, tracked: dict[str, str], me: int,
          markers: dict[int, str] | None = None) -> dict[int, str]:
    """pid -> why, for every live process the attempt owns: a recorded identity; a process in a recorded process
    group or session; a process on the root's terminal that started after the attempt began; (with `markers`)
    one whose marker equals the attempt's terminal handle; and every live descendant of those, to a fixpoint."""
    tty, began = prov.get("tty"), prov.get("began_at")
    pgids, sids = set(prov.get("pgids") or []), set(prov.get("sids") or [])
    out: dict[int, str] = {}
    for p in procs.values():
        if p.pid in (1, me) or p.zombie:
            continue
        if p.pgid in pgids:
            out[p.pid] = "process_group"
        elif p.sid in sids:
            out[p.pid] = "session"
        elif tty and p.tty == tty and began is not None and _after(p, began):
            out[p.pid] = "terminal"
        elif markers and markers.get(p.pid) == prov.get("terminal"):
            out[p.pid] = "marker"
        elif tracked.get(str(p.pid)) == p.start:
            out[p.pid] = "recorded"
    grew = True
    while grew:
        grew = False
        for p in procs.values():
            if p.ppid in out and p.pid not in out and p.pid not in (1, me) and not p.zombie:
                out[p.pid] = "descendant"
                grew = True
    return out


def _markers(scanner: Scanner, procs: dict[int, Proc], began: float, me: int) -> dict[int, str]:
    """pid -> marker value, for this user's live processes that started after the attempt began. Only the value
    is kept, and only when it is shaped like a handle."""
    uid = os.getuid()
    out = {}
    for p in procs.values():
        if p.pid in (1, me) or p.zombie or p.uid not in (-1, uid) or not _after(p, began):
            continue
        read = scanner.marker(p.pid)
        if read.value is not None:
            out[p.pid] = read.value
    return out


def _discover(rec: Record, procs: dict[int, Proc], scanner: Scanner, me: int) -> None:
    """Find the agent root: the processes whose marker equals the attempt's terminal handle. Record their
    terminal, process groups and sessions."""
    prov = rec.root
    found = {pid: procs[pid] for pid, v in _markers(scanner, procs, prov["began_at"], me).items()
             if v == prov["terminal"]}
    if not found:
        return
    prov["roots"] = {str(pid): p.start for pid, p in sorted(found.items())}
    ttys = {p.tty for p in found.values()}
    if len(ttys) != 1 or not next(iter(ttys)):
        rec.gap(f"root_terminal_unknown: the agent root has {'no terminal' if ttys == {''} else 'several'} "
                "controlling terminal(s), so its detached descendants cannot be followed")
    else:
        prov["tty"] = next(iter(ttys))
    rec.tracked.update(prov["roots"])


def _check_collisions(c, rec: Record, procs: dict[int, Proc], me: int) -> None:
    """One terminal per attempt: a process that predates the attempt on its terminal, process groups or
    sessions, or another open attempt with any of them, is a collision. Never guessed around."""
    prov = rec.root
    tty, began = prov.get("tty"), prov["began_at"]
    pgids, sids = set(prov.get("pgids") or []), set(prov.get("sids") or [])
    for p in procs.values():
        if p.pid == me or p.zombie or _after(p, began):
            continue
        shared = [n for n, hit in (("terminal", tty and p.tty == tty), ("process group", p.pgid in pgids),
                                   ("session", p.sid in sids)) if hit]
        if shared:
            rec.gap(f"collision: pid {p.pid}, which predates the attempt, shares its {' and '.join(shared)}")
    for other in _open_records(c, rec.attempt_id):
        o = other.root
        shared = [n for n, hit in (("terminal", tty and o.get("tty") == tty),
                                   ("process group", pgids & set(o.get("pgids") or [])),
                                   ("session", sids & set(o.get("sids") or []))) if hit]
        if shared:
            rec.gap(f"collision: attempt {other.attempt_id} has the same {' and '.join(shared)}")


def _poll(c, rec: Record, scanner: Scanner, folder: Path, now: float, me: int | None = None) -> None:
    me = os.getpid() if me is None else me
    prov = rec.root
    if rec.last_poll_at is not None and now - rec.last_poll_at > 2 * rec.interval:
        rec.gap(f"missed_poll: {now - rec.last_poll_at:.1f}s since the last poll (limit {2 * rec.interval:.1f}s)")
    elif rec.last_poll_at is None and prov and prov.get("from_send") and now - prov["began_at"] > 2 * rec.interval:
        rec.gap(f"late_first_observation: the first poll came {now - prov['began_at']:.1f}s after the start was "
                f"sent (limit {2 * rec.interval:.1f}s)")
    procs = None
    try:
        procs = scanner.processes()
    except ScanError as e:
        rec.gap(f"process_scan_failed: {e}")
    if procs is not None and prov and "pending" in prov:
        _buffer(rec, procs, scanner, me)
        _link_pending(rec)
    if procs is not None and prov and prov.get("terminal"):
        if not prov.get("roots"):
            _discover(rec, procs, scanner, me)
            _link_pending(rec)  # the root found by its marker now: link what the buffer saw under it
        for spid, start in rec.tracked.items():
            p = procs.get(int(spid))
            if p is not None and p.start != start:
                rec.gap(f"conflicting_identity: pid {spid} now has start time {p.start!r}, recorded {start!r}")
        if prov.get("roots"):
            for pid in owned(procs, prov, rec.tracked, me):
                p = procs[pid]
                rec.tracked.setdefault(str(pid), p.start)
                for key, value in (("pgids", p.pgid), ("sids", p.sid)):
                    if value > 1 and value not in prov[key]:
                        prov[key] = sorted({*prov[key], value})
            _check_collisions(c, rec, procs, me)
    try:
        objs = {tuple(o) for o in rec.objects} | folder_objects(folder)
        rec.objects = [list(o) for o in sorted(objs)]
    except ScanError as e:
        rec.gap(f"folder_scan_failed: {e}")
    rec.first_poll_at = rec.first_poll_at or now
    rec.last_poll_at = now
    rec.polls += 1


def poll(store, attempt_id: str, scanner: Scanner, folder: Path, now: Callable[[], float] = time.time) -> list[str]:
    """One observation poll, recorded only while the attempt is still observed (checked in the same
    transaction). Returns the gaps recorded so far."""
    with store.tx() as c:
        rec = Record.load(c, attempt_id)
        if rec is None:
            return [f"missing_provenance: no observation record for attempt {attempt_id}"]
        if phase(c, attempt_id) not in OBSERVED_PHASES:
            return list(rec.gaps)  # ended or quarantined meanwhile: its observation is closed
        _poll(c, rec, scanner, folder, now())
        rec.save(c)
        return list(rec.gaps)


@dataclass
class Inventory:
    cls: str | None                 # None (clean) | known_survivor | observation_gap
    reasons: list[str]
    evidence: dict
    state: str | None = None        # owned_digest() of exactly the record this inventory scanned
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


def scan_clean(scanner: Scanner, prov: dict | None, identities: dict[str, str], objects: set[tuple[int, int]],
               folders: list[Path], me: int | None = None) -> tuple[list[dict], list[dict], list[str]]:
    """(survivors, handles, gaps) for a complete inventory: which processes the attempt owns (recorded
    identities, recorded process groups and sessions, its terminal, its marker, and their descendants), which
    handles refer to the folder's objects, and what could not be determined."""
    me = os.getpid() if me is None else me
    prov = prov or {}
    gaps: list[str] = []
    try:
        procs = scanner.processes()
        handles = scanner.handles()
    except ScanError as e:
        return [], [], [f"inventory_incomplete: {e}"]
    markers = _markers(scanner, procs, prov["began_at"], me) if prov.get("terminal") else None
    own = owned(procs, prov, identities, me, markers)
    survivors = [{"pid": pid, "start": procs[pid].start, "via": why} for pid, why in sorted(own.items())]
    hits = []
    for h in _hits(handles, objects, folders, me):
        holder = procs.get(h.pid)
        row = {**asdict(h), "holder_start": holder.start if holder else None}
        hits.append(row)
        if holder is None:
            gaps.append(f"handle_holder_unknown: pid {h.pid} holds {h.name!r} but is not in the process table")
        elif h.pid not in own:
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
        observed = phase(c, attempt_id) in OBSERVED_PHASES
        for folder in folders[:1]:
            _poll(c, rec, scanner, folder, t)
        if rec.root and rec.root.get("terminal") and not rec.root.get("roots"):
            rec.gap(f"missing_provenance: no process carried the marker of terminal {rec.root['terminal']}, so the "
                    "agent root and its descendants were never observed")
        if rec.root and rec.root.get("from_send") and rec.root.get("dispatch") is None:
            rec.gap("missing_provenance: the dispatch's terminal handle was never attached to the observation")
        if observed:
            rec.save(c)  # a closed observation (ended or quarantined) is never changed
        state = rec.owned_digest()  # the baseline is what this scan evaluates, never a later watcher update
    objects = {tuple(o) for o in rec.objects}
    survivors, hits, gaps = scan_clean(scanner, rec.root, rec.tracked, objects, folders)
    notes = [f"cwd: pid {h['pid']} works in {h['name']}" for h in hits if h["fd"] == "cwd"]
    all_gaps = rec.gaps + [g for g in gaps if g not in rec.gaps]
    cls = GAP if all_gaps else SURVIVOR if (survivors or hits) else None
    reasons = list(all_gaps) + [f"survivor: pid {s['pid']} (started {s['start']}, {s['via']})" for s in survivors] \
        + [f"open handle: pid {h['pid']} {h['fd']} {h['name']}" for h in hits]
    root = {k: v for k, v in rec.root.items() if k != "pending"} if rec.root else rec.root  # never unrelated ones
    evidence = {"attempt_id": attempt_id, "root": root, "tracked": rec.tracked, "survivors": survivors,
                "handles": hits, "gaps": all_gaps, "notes": rec.notes + notes, "polls": rec.polls,
                "first_poll_at": rec.first_poll_at, "last_poll_at": rec.last_poll_at, "scanned_at": t,
                "folders": [str(f) for f in folders], "platform": sys.platform, "containment": "unverified"}
    return Inventory(cls, reasons, evidence, state)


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
        if a is None or a["phase"] not in OBSERVED_PHASES or not a["workdir"]:
            return
        if a["deadline_at"] and now() > a["deadline_at"] + WATCH_AFTER_DEADLINE:
            return  # nobody collected it: the next poll is late, which is recorded as a gap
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
