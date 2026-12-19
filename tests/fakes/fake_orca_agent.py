#!/usr/bin/env python3
"""Scripted stand-in for the `claude` (or `codex`) agent CLI, for an isolated `orca serve` runtime only.

It never calls a provider. Orca launches it exactly as it launches the real agent (through the agent command
setting), so the lifecycle under test is Orca's own: Orca waits for the composer, pastes the worker brief, presses
Enter, watches the agent's hook events, and receives `worker_done` from the agent's shell.

What it does, in order:
  * `--version` prints a version line and exits (Orca probes agents this way).
  * Draws a composer with the same terminal markers the real agent prints, then runs the `SessionStart` hook.
  * On Enter, runs `UserPromptSubmit`, reads the pasted brief, and follows the `FAKE-AGENT: {json}` line in it.
  * Ends the turn with the `Stop` hook and returns to an idle composer, unless the scenario exits.

Scenario keys (all optional):
  files      {relative path: text} written under the stage's out/ (the stage comes from `MALACLAW-STAGE:`)
  spawn      list of "child" | "bg" | "nohup" | "setsid" | "doublefork": long sleepers started before finishing
  pidfile    absolute path: {"agent": pid, "<kind>": pid, ...} written after spawning
  heartbeat  absolute path: a timestamp appended every 0.2 s until the agent dies
  ignore_signals  true: the agent and its sleepers ignore SIGTERM, SIGHUP and SIGINT
  delay      seconds to wait before finishing
  finish     "done" (default) | "failed" | "exit" | "hang" | "quota"
  exit_code  exit code for "exit" and "quota" (default 0 and 1)
  listing    absolute path: the sorted file list of out/ as the turn starts (what a resume was seeded with)
  delete     list of relative paths removed from out/ before `files` are written
  turns, counter  a list of scenarios and a counter file: the n-th turn for the Task uses turns[n] (the last
             one repeats), merged over the other keys
  lease_dir  absolute path: where this scenario's sleepers keep their lease files (default: the global one)
  probe      a nonce: logged with this process's own path and content hash (the harness's launch check)
  locked_dir relative path: a directory created under the stage's out/ with mode 000 (no one but root can
             list it), so the observer's scan of the attempt folder is denied
  detach_on  absolute path: once the files are written, wait (up to 120 s) for this file, then start one
             daemonised sleeper at once (new session, second fork, parent gone, no terminal, no open file, working
             directory /), add it to the pidfile as "detached", and write {"start", "end"} (epoch seconds,
             just before the first fork and once the sleeper's pid is known) to the trigger's path plus ".at".
             The pidfile and that file are published atomically (a new file renamed over the old)

Every path the brief names (the stage, and pidfile, heartbeat, listing, counter, lease_dir) must lie inside
FAKE_ORCA_AGENT_ROOT, a directory the test owns; `files` and `delete` entries must be relative paths inside the
stage's out/. Files are opened relative to a descriptor for that root, one component at a time with O_NOFOLLOW,
and a write target must be a regular file with a single link (no symlink, hard link or FIFO); nothing is written
when FAKE_ORCA_AGENT_ROOT is unset. The heartbeat file is opened once and written through that descriptor.

Leases: the agent holds a lease file in FAKE_ORCA_AGENT_LEASES (and another in the brief's lease_dir, once it
has read one), and every sleeper it starts holds its own. Each process checks its lease at least once a second.
The agent exits when a lease is deleted, after a hard timeout (FAKE_ORCA_AGENT_LEASE_TTL, 300 s by default), or
when its parent dies. Sleepers are detached on purpose and do not watch their original parent: they exit only
when their lease is deleted or after the same 300 s bound. Teardown deletes the
leases and waits; nothing needs a signal. Sleepers carry `malaclaw-fake-sleeper:<MALACLAW_ISO_TOKEN>` as their
last argument so the harness can recognise them when it reports leftovers.
Hook events are delivered by running the commands of the hook plugin Orca names in ORCA_CLAUDE_HOOK_PLUGIN_DIR,
as the real agent would.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import select
import signal
import stat
import subprocess
import sys
import termios
import threading
import time
import tty
import uuid
from pathlib import Path

IS_CODEX = Path(sys.argv[0]).name.startswith("codex")
# Claude: mode 2031 + bracketed paste, then the composer glyph. Codex: bracketed paste, then its empty
# composer row with the placeholder and a status row under it; the cursor goes back to the composer.
COMPOSER = ("\x1b[?2004h\r\n\u203a Ask Codex to do anything\r\n\r\n  ? for shortcuts · 100% context left"
            "\x1b[2A\r\x1b[2C" if IS_CODEX
            else "\x1b[?2031h\x1b[?2004h\r\n❯ ")
QUOTA_TEXT = "Claude usage limit reached. Your limit will reset at 3pm (UTC)."
SESSION = str(uuid.uuid4())
LOG = os.environ.get("FAKE_ORCA_AGENT_LOG")


def log(**fields) -> None:
    if LOG:
        with open(LOG, "a") as f:
            f.write(json.dumps({"pid": os.getpid(), "t": time.time(), **fields}) + "\n")


def hook(event: str, **payload) -> None:
    """Run the hooks Orca installed for `event` with the agent's payload shape, as a direct child."""
    # Hook scripts live in the runtime's own home, next to the agent config Orca injected.
    cfg = os.environ.get("ORCA_CLAUDE_CONFIG_DIR")
    home = Path(cfg).parent if cfg else None
    if IS_CODEX:
        codex_home = os.environ.get("CODEX_HOME") or (str(home / ".codex") if home else "")
        hooks_file = Path(codex_home) / "hooks.json" if codex_home else None
    else:
        plugin = os.environ.get("ORCA_CLAUDE_HOOK_PLUGIN_DIR")
        hooks_file = Path(plugin) / "hooks" / "hooks.json" if plugin else None
    if hooks_file is None:
        return
    try:
        groups = json.loads(hooks_file.read_text())["hooks"].get(event, [])
    except (OSError, ValueError, KeyError):
        return
    body = json.dumps({"session_id": SESSION, "transcript_path": "", "cwd": os.getcwd(),
                       "hook_event_name": event, **payload})
    env = dict(os.environ)
    if home and (home / ".orca" / "agent-hooks").is_dir():
        env["HOME"] = str(home)
        env.setdefault("ORCA_AGENT_HOOK_ROOT", str(home / ".orca"))
    for group in groups:
        for h in group.get("hooks", []):
            if h.get("type") == "command":
                try:
                    subprocess.run(["/bin/sh", "-c", h["command"]], input=body, text=True, env=env,
                                   capture_output=True, timeout=h.get("timeout", 10))
                except (OSError, subprocess.TimeoutExpired):
                    pass
    log(hook=event)


def orca(*args: str) -> int:
    """An orchestration call, only through the harness's guarded wrapper (FAKE_ORCA_AGENT_ORCA), which checks
    the runtime's identity and pins the call to it. There is no fallback to an inherited `orca`."""
    exe = os.environ.get("FAKE_ORCA_AGENT_ORCA")
    if not exe or not os.path.isabs(exe):
        log(orca=args[:3], refused="FAKE_ORCA_AGENT_ORCA is not set to the harness wrapper")
        return 70
    p = subprocess.run([exe, "orchestration", *args, "--json"], capture_output=True, text=True)
    log(orca=args[:3], rc=p.returncode, out=p.stdout[-400:], err=p.stderr[-400:])
    return p.returncode


class Escape(ValueError):
    """A path from the brief points outside the directory the test owns, or at something other than a plain file."""


def allowed_root() -> Path:
    root = os.environ.get("FAKE_ORCA_AGENT_ROOT")
    if not root or not os.path.isabs(root):
        raise Escape("FAKE_ORCA_AGENT_ROOT is not set to an absolute directory")
    return Path(os.path.realpath(root))


def _lexical(path: str, base: Path | None) -> Path:
    if base is None:
        if not path or not os.path.isabs(path):
            raise Escape(f"{path!r} is not absolute")
        p = Path(os.path.normpath(path))
    else:
        if not path or os.path.isabs(path) or ".." in Path(path).parts:
            raise Escape(f"{path!r} must be a relative path inside the stage")
        p = Path(os.path.normpath(base / path))
    for short, full in (("/var/", "/private/var/"), ("/tmp/", "/private/tmp/")):
        if str(p).startswith(short):
            p = Path(full + str(p)[len(short):])
    return p


def parts_inside(path: str, base: Path | None = None) -> list[str]:
    """The components of `path` (absolute, or relative to `base`) below the allowed root; no `..`."""
    root = allowed_root()
    p = _lexical(path, base)
    if p != root and root not in p.parents:
        raise Escape(f"{path!r} is outside {root}")
    return list(p.relative_to(root).parts)


def confine(path: str, base: Path | None = None) -> Path:
    """`path` as a path inside the allowed root, checked lexically and with no symlink on any existing component.
    Paths are only ever opened through `open_inside`, which re-checks every component as it opens it."""
    parts = parts_inside(path, base)
    if parts:
        fd = _walk(parts[:-1], create=False, missing_ok=True)
        if fd >= 0:
            try:
                if stat.S_ISLNK(os.stat(parts[-1], dir_fd=fd, follow_symlinks=False).st_mode):
                    raise Escape(f"{path!r} is a symlink")
            except FileNotFoundError:
                pass
            finally:
                os.close(fd)
    return allowed_root().joinpath(*parts)


def _walk(dirs: list[str], *, create: bool, missing_ok: bool = False) -> int:
    """A descriptor for root/dirs..., opened one component at a time relative to the previous one with
    O_NOFOLLOW, so no symlink anywhere on the way is followed. Returns -1 when a directory is missing and
    `missing_ok`."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    cur = os.open(allowed_root(), flags)
    for name in dirs:
        try:
            nxt = os.open(name, flags, dir_fd=cur)
        except FileNotFoundError:
            if not create:
                os.close(cur)
                if missing_ok:
                    return -1
                raise
            try:
                os.mkdir(name, 0o755, dir_fd=cur)  # mkdir never follows a symlink in the last component
                nxt = os.open(name, flags, dir_fd=cur)
            except OSError as e:
                os.close(cur)
                raise Escape(f"{name!r} on the way could not be created as a directory ({e.strerror})") from None
        except OSError as e:  # ELOOP: a symlink; ENOTDIR: a file
            os.close(cur)
            raise Escape(f"{name!r} on the way is not a real directory ({e.strerror})") from None
        os.close(cur)
        cur = nxt
    return cur


def open_inside(path: str, mode: str = "w", base: Path | None = None) -> int:
    """Open a regular file inside the allowed root: "w" (create, truncate), "a" (create, append) or "r".
    Every directory is opened relative to its parent with O_NOFOLLOW, the file itself with O_NOFOLLOW and
    O_NONBLOCK (a FIFO cannot block the open), and the result must be a regular file with a single link. The
    file is truncated only after those checks."""
    parts = parts_inside(path, base)
    if not parts:
        raise Escape(f"{path!r} is the root directory itself")
    parent = _walk(parts[:-1], create=mode != "r")
    flags = os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    flags |= os.O_RDONLY if mode == "r" else os.O_WRONLY | os.O_CREAT | (os.O_APPEND if mode == "a" else 0)
    try:
        fd = os.open(parts[-1], flags, 0o644, dir_fd=parent)
    except FileNotFoundError:
        raise
    except OSError as e:  # ELOOP (a symlink), ENXIO (a FIFO with no reader), ...
        raise Escape(f"{path!r} cannot be opened as a plain file ({e.strerror})") from None
    finally:
        os.close(parent)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        os.close(fd)
        raise Escape(f"{path!r} is not a regular file with a single link")
    os.set_blocking(fd, True)
    if mode == "w":
        os.ftruncate(fd, 0)
    return fd


def write_all(fd: int, data: bytes, write=os.write) -> None:
    """Write every byte of `data`, continuing after short writes; a write that makes no progress is an error."""
    view = memoryview(data)
    while view:
        n = write(fd, view)
        if n <= 0:
            raise OSError("a write made no progress")
        view = view[n:]


def write_inside(path, body: str, base: Path | None = None) -> None:
    fd = open_inside(str(path), "w", base)
    try:
        write_all(fd, body.encode())
    finally:
        os.close(fd)


def replace_inside(path, body: str) -> None:
    """Publish `body` at `path` (inside the root) atomically: write a new temporary file in the same directory,
    then rename it over the target, so a reader sees the old content or the new, never a partial file. The
    rename replaces a symlink at the target itself, never its target."""
    parts = parts_inside(str(path))
    if not parts:
        raise Escape(f"{path!r} is the root directory itself")
    parent = _walk(parts[:-1], create=True)
    tmp = f".{parts[-1]}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644,
                     dir_fd=parent)
        try:
            write_all(fd, body.encode())  # all of it, or an error before the rename (the old record stays)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.rename(tmp, parts[-1], src_dir_fd=parent, dst_dir_fd=parent)
    except BaseException:
        try:
            os.unlink(tmp, dir_fd=parent)
        except OSError:
            pass
        raise
    finally:
        os.close(parent)


def read_inside(path, base: Path | None = None) -> str | None:
    try:
        fd = open_inside(str(path), "r", base)
    except FileNotFoundError:
        return None
    with os.fdopen(fd) as f:
        return f.read()


def unlink_inside(rel: str, base: Path) -> None:
    parts = parts_inside(rel, base)
    parent = _walk(parts[:-1], create=False, missing_ok=True)
    if parent < 0:
        return
    try:
        os.unlink(parts[-1], dir_fd=parent)  # removes a symlink itself, never its target
    except FileNotFoundError:
        pass
    finally:
        os.close(parent)


def list_inside(path: str) -> list[str]:
    """Regular files under a directory inside the root, walked by descriptor without following symlinks."""
    parts = parts_inside(path)
    fd = _walk(parts, create=False, missing_ok=True)
    if fd < 0:
        return []
    try:
        return sorted(os.path.normpath(os.path.join(d, f)) for d, _dirs, files, dfd in
                      os.fwalk(".", dir_fd=fd, follow_symlinks=False)
                      for f in files if stat.S_ISREG(os.stat(f, dir_fd=dfd, follow_symlinks=False).st_mode))
    finally:
        os.close(fd)


def start_heartbeat(path: str, interval: float = 0.2) -> threading.Event:
    """Append a timestamp every `interval` seconds through one descriptor opened once with `open_inside`; the
    path is never reopened, so replacing it later cannot redirect the writes."""
    fd = open_inside(path, "a")
    stop = threading.Event()

    def beat():
        try:
            while not stop.is_set():
                os.write(fd, f"{time.time()}\n".encode())
                stop.wait(interval)
        finally:
            os.close(fd)
    threading.Thread(target=beat, daemon=True).start()
    return stop


# -- leases: every fake process and every sleeper it starts exits once its lease file is gone ---------------

LEASE_TTL = float(os.environ.get("FAKE_ORCA_AGENT_LEASE_TTL", "300"))  # hard self-timeout, seconds


def leases_dir() -> str:
    d = os.environ.get("FAKE_ORCA_AGENT_LEASES")
    if not d:
        raise Escape("FAKE_ORCA_AGENT_LEASES is not set")
    return d


def make_lease(directory: str, name: str) -> str:
    """Create an empty lease file `directory/name` inside the root and return its path."""
    path = os.path.join(directory, name)
    write_inside(path, f"{os.getpid()}\n")
    return path


def lease_alive(path: str) -> bool:
    parts = parts_inside(path)
    fd = _walk(parts[:-1], create=False, missing_ok=True)
    if fd < 0:
        return False
    try:
        st = os.stat(parts[-1], dir_fd=fd, follow_symlinks=False)
        return stat.S_ISREG(st.st_mode)
    except FileNotFoundError:
        return False
    finally:
        os.close(fd)


LEASE_EXITS = True  # tests that hold a lease in-process set this to False


def hold_lease(path: str, *, ttl: float = LEASE_TTL, on_end=None, interval: float = 0.5,
               watch_parent: bool = True, exit_process: bool = True) -> threading.Thread:
    """Watch the lease from a thread: once it is deleted or cannot be read (taken as revoked), the hard timeout
    passes, or the parent process dies, call `on_end(reason)` and then leave the process with os._exit in a
    `finally`, so no error in the shutdown path can keep it alive (`exit_process=False` only for tests)."""
    deadline = time.time() + ttl
    parent = os.getppid()

    def end(reason: str) -> None:
        try:
            try:
                log(lease_end=reason, lease=path)
            finally:
                if on_end is not None:
                    on_end(reason)
        finally:
            if exit_process:
                os._exit(0)

    def revoked() -> bool:
        try:
            return not lease_alive(path)
        except Exception:  # an unreadable lease counts as revoked
            return True

    def watch():
        reason = "watchdog error"
        try:
            while True:
                if revoked():
                    reason = "lease deleted"
                    break
                if time.time() > deadline:
                    reason = "timeout"
                    break
                if watch_parent and os.getppid() != parent:
                    reason = "parent died"
                    break
                time.sleep(interval)
        finally:
            end(reason)
    t = threading.Thread(target=watch, daemon=True)
    t.start()
    return t


LEAVE = None  # set by main(): how the agent leaves when one of its leases ends
TEST_LEASE = None  # the agent's lease in the test's own lease_dir, once a brief names one


# A sleeper: detached on purpose (bg, nohup and setsid sleepers outlive the agent that started them), so the death
# of its original parent does not end it. It checks its lease every second and leaves once the lease is deleted,
# or after LEASE_TTL seconds (300 by default) in any case.
SLEEP_LOOP = ('n=0; while [ "$n" -lt "$FAKE_TTL" ] && [ -f "$FAKE_LEASE" ]; do sleep 1; n=$((n+1)); done; '
              'rm -f "$FAKE_LEASE"')


def spawn(kind: str, ignore: bool, lease_dir: str) -> int:
    lease = make_lease(lease_dir, f"{kind}-{os.getpid()}-{uuid.uuid4().hex[:8]}.lease")
    loop = ("trap '' TERM HUP INT; " if ignore else "") + SLEEP_LOOP
    mark = f"malaclaw-fake-sleeper:{os.environ.get('MALACLAW_ISO_TOKEN', 'none')}"  # last argv word of each sleeper
    env = {**os.environ, "FAKE_LEASE": lease, "FAKE_TTL": str(int(LEASE_TTL)), "FAKE_LOOP": loop,
           "FAKE_MARK": mark}
    if kind == "child":
        return subprocess.Popen(["/bin/sh", "-c", loop, mark], env=env).pid
    inner = {"bg": '/bin/sh -c "$FAKE_LOOP" "$FAKE_MARK" >/dev/null 2>&1 & echo $!',
             "nohup": 'nohup /bin/sh -c "$FAKE_LOOP" "$FAKE_MARK" >/dev/null 2>&1 & echo $!',
             "setsid": "/usr/bin/python3 -c 'import os,sys; os.setsid(); "
                       "os.execv(\"/bin/sh\", [\"sh\", \"-c\", sys.argv[1], sys.argv[2]])' "
                       '"$FAKE_LOOP" "$FAKE_MARK" >/dev/null 2>&1 & echo $!',
             # daemonise: new session, fork again so the sleeper is not a session leader, parent exits
             "doublefork": "/usr/bin/python3 -c 'import os,sys\nos.setsid()\npid = os.fork()\nif pid:\n"
                           "    print(pid, flush=True); os._exit(0)\n"
                           "os.dup2(os.open(\"/dev/null\", os.O_RDWR), 1)\n"
                           "os.execv(\"/bin/sh\", [\"sh\", \"-c\", sys.argv[1], sys.argv[2]])' "
                           '"$FAKE_LOOP" "$FAKE_MARK" 2>/dev/null </dev/null'}[kind]
    # A shell starts the grandchild in the background and exits, so the grandchild's parent is gone.
    out = subprocess.run(["/bin/sh", "-c", inner], capture_output=True, text=True, env=env).stdout.split()
    return int(out[-1]) if out else -1


def lock_dir_inside(rel: str, base: Path) -> None:
    """Create `rel` under `base` (inside the root) as a new directory, then remove every permission from it."""
    parts = parts_inside(rel, base)
    if not parts:
        raise Escape(f"{rel!r} is the root directory itself")
    parent = _walk(parts[:-1], create=True)
    try:
        os.mkdir(parts[-1], 0o700, dir_fd=parent)  # a new directory: never an existing file or a symlink's target
        os.chmod(parts[-1], 0, dir_fd=parent)
    finally:
        os.close(parent)


def daemonise(lease_dir: str) -> int:
    """Start one sleeper as a daemon, directly: fork, new session, fork again, the middle process exits. The
    sleeper is not a session leader, has no controlling terminal, its parent is gone, its working directory is
    / and its only descriptors are /dev/null. The whole sequence takes milliseconds, and the sleeper itself is
    /bin/sh, whose environment macOS does not show to other processes. Returns the sleeper's pid."""
    lease = make_lease(lease_dir, f"detached-{os.getpid()}-{uuid.uuid4().hex[:8]}.lease")
    mark = f"malaclaw-fake-sleeper:{os.environ.get('MALACLAW_ISO_TOKEN', 'none')}"
    env = {**os.environ, "FAKE_LEASE": lease, "FAKE_TTL": str(int(LEASE_TTL))}
    argv = ["sh", "-c", SLEEP_LOOP, mark]
    r, w = os.pipe()
    middle = os.fork()
    if middle == 0:  # only os calls from here to exec or _exit
        try:
            os.close(r)
            os.setsid()
            sleeper = os.fork()
            if sleeper == 0:
                os.chdir("/")
                null = os.open("/dev/null", os.O_RDWR)
                for fd in (0, 1, 2):
                    os.dup2(null, fd)
                os.closerange(3, 65536)
                os.execve("/bin/sh", argv, env)
            os.write(w, str(sleeper).encode())
        finally:
            os._exit(0)
    os.close(w)
    try:
        data = os.read(r, 32)
    finally:
        os.close(r)
        os.waitpid(middle, 0)
    return int(data) if data else -1


def wait_for(path: str, timeout: float = 120, every: float = 0.002) -> bool:
    """Wait for a file inside the root to exist, checking every 2 ms."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if read_inside(path) is not None:
            return True
        time.sleep(every)
    return False


def self_identity() -> dict:
    exe = os.path.realpath(sys.argv[0])
    with open(exe, "rb") as f:
        return {"exe": exe, "sha256": hashlib.sha256(f.read()).hexdigest()}


def run_turn(text: str) -> bool:
    """Follow the brief; return False when the scenario ends the agent process."""
    hook("UserPromptSubmit", prompt=text[:2000])
    sys.stdout.write("\r\n✻ Working…\r\n")
    sys.stdout.flush()
    ids = re.search(r"--from (\S+) --type worker_done .*?--task-id (\S+) --dispatch-id (\S+)", text)
    stage = re.search(r"^MALACLAW-STAGE: (.+?)\s*$", text, re.M)
    m = re.search(r"^FAKE-AGENT: (\{.*\})\s*$", text, re.M)
    scenario = json.loads(m.group(1)) if m else {}
    if scenario.get("probe"):
        log(probe=str(scenario["probe"]), **self_identity())
    try:
        return _follow(scenario, ids, stage)
    except Escape as e:  # refuse the whole scenario: report failure, write nothing more
        log(refused=str(e))
        if ids:
            frm, task, dispatch = ids.groups()
            orca("send", "--from", frm, "--type", "worker_done", "--subject", "fake refused its scenario",
                 "--body", f"A scenario path was refused: {e}. Nothing was written there. Nothing is left.",
                 "--task-id", task, "--dispatch-id", dispatch, "--outcome", "failed")
        hook("Stop", stop_hook_active=False)
        return True


def _follow(scenario: dict, ids, stage) -> bool:
    if scenario.get("turns") and scenario.get("counter"):  # the Task's n-th dispatch follows turns[n]
        counter = str(confine(scenario["counter"]))
        n = int(read_inside(counter) or 0)
        write_inside(counter, str(n + 1))
        scenario = {**scenario, **scenario["turns"][min(n, len(scenario["turns"]) - 1)]}
    log(turn=True, ids=ids.groups() if ids else None, stage=stage.group(1) if stage else None, scenario=scenario)
    paths = {k: str(confine(scenario[k])) for k in ("pidfile", "heartbeat", "listing", "lease_dir", "detach_on")
             if scenario.get(k)}
    global TEST_LEASE
    if paths.get("lease_dir") and LEAVE is not None and TEST_LEASE is None:  # the test's own cleanup ends it too
        TEST_LEASE = make_lease(paths["lease_dir"], f"agent-{os.getpid()}-{uuid.uuid4().hex[:8]}.lease")
        hold_lease(TEST_LEASE, on_end=LEAVE, exit_process=LEASE_EXITS)
    ignore = bool(scenario.get("ignore_signals"))
    if ignore:
        for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(s, signal.SIG_IGN)
    if stage:
        out = confine(stage.group(1)) / "out"
        if "listing" in paths:
            write_inside(paths["listing"], json.dumps(list_inside(str(out))))
        for rel in scenario.get("delete", []):
            unlink_inside(rel, out)
        for rel, body in scenario.get("files", {}).items():
            write_inside(rel, body, base=out)
        if scenario.get("locked_dir"):
            lock_dir_inside(scenario["locked_dir"], out)
    elif scenario.get("files") or scenario.get("delete") or scenario.get("locked_dir"):
        raise Escape("files, delete or locked_dir without a MALACLAW-STAGE line")
    pids = {"agent": os.getpid()}
    for kind in scenario.get("spawn", []):
        pids[kind] = spawn(kind, ignore, paths.get("lease_dir") or leases_dir())
    if "pidfile" in paths:
        replace_inside(paths["pidfile"], json.dumps(pids))
    if "detach_on" in paths:
        if not wait_for(paths["detach_on"]):
            raise Escape("detach_on: the trigger file never appeared")
        began = time.time()
        pids["detached"] = daemonise(paths.get("lease_dir") or leases_dir())
        replace_inside(paths["detach_on"] + ".at", json.dumps({"start": began, "end": time.time()}))
        if "pidfile" in paths:
            replace_inside(paths["pidfile"], json.dumps(pids))
    if "heartbeat" in paths:
        start_heartbeat(paths["heartbeat"])
    time.sleep(float(scenario.get("delay", 0)))
    finish = scenario.get("finish", "done")
    if finish == "hang":
        while True:
            time.sleep(1)
    if finish == "quota":
        sys.stdout.write(f"\r\n{QUOTA_TEXT}\r\n")
        sys.stdout.flush()
        hook("StopFailure", error="rate_limit", error_message=QUOTA_TEXT)
        sys.exit(int(scenario.get("exit_code", 1)))
    if finish == "exit":
        sys.exit(int(scenario.get("exit_code", 0)))
    if ids:
        frm, task, dispatch = ids.groups()
        outcome = "failed" if finish == "failed" else "succeeded"
        orca("send", "--from", frm, "--type", "worker_done", "--subject", f"fake {outcome}",
             "--body", "The fake agent followed its scenario. It made no provider call. Nothing is left.",
             "--task-id", task, "--dispatch-id", dispatch, "--outcome", outcome)
    hook("Stop", stop_hook_active=False)
    return True


def main() -> int:
    if "--version" in sys.argv:
        print("codex-cli 0.80.0" if IS_CODEX else "2.1.302 (Claude Code)")
        return 0
    if "--help" in sys.argv:
        print("Usage: fake agent (offline test double)")
        return 0
    if IS_CODEX and "app-server" in sys.argv:  # the fake has no app server; say so and leave
        print("fake codex: app-server is not supported", file=sys.stderr)
        return 2
    log(argv=sys.argv, cwd=os.getcwd(), orca_env=sorted(k for k in os.environ if k.startswith("ORCA_")))
    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd) if os.isatty(fd) else None
    try:  # no lease, no run: a fake that could not be told to leave never starts
        lease = make_lease(leases_dir(), f"agent-{os.getpid()}-{uuid.uuid4().hex[:8]}.lease")
    except (Escape, OSError) as e:
        print(f"fake agent: cannot hold a lease ({e}); refusing to run", file=sys.stderr)
        return 2

    def leave(_reason: str) -> None:
        try:
            if old:
                termios.tcsetattr(fd, termios.TCSANOW, old)
        except Exception:
            pass
        finally:
            try:
                for held in (lease, TEST_LEASE):
                    if held:
                        unlink_inside(os.path.basename(held), Path(os.path.dirname(held)))
            except Exception:
                pass
            finally:
                os._exit(0)  # unconditional
    global LEAVE
    LEAVE = leave
    hold_lease(lease, on_end=leave)
    if old:  # raw before the composer appears: Orca pastes as soon as it sees it
        tty.setraw(fd)
    hook("SessionStart", source="startup")
    banner = "codex (fake, offline)" if IS_CODEX else "✳ Claude Code (fake, offline)"
    sys.stdout.write(f"\x1b[2J\x1b[H{banner}\r\n" + COMPOSER)
    sys.stdout.flush()
    buf = ""
    try:
        while True:
            if not select.select([fd], [], [], 1.0)[0]:
                continue
            chunk = os.read(fd, 65536).decode("utf-8", "replace")
            if not chunk:
                return 0
            buf += chunk
            if "\x03" in chunk:
                return 130
            # Enter outside a bracketed paste submits the composer.
            if "\r" in chunk and buf.count("\x1b[200~") == buf.count("\x1b[201~"):
                text, buf = buf, ""
                if old:
                    termios.tcsetattr(fd, termios.TCSADRAIN, old)
                alive = run_turn(text.replace("\x1b[200~", "").replace("\x1b[201~", ""))
                if old:
                    tty.setraw(fd)
                if not alive:
                    return 0
                sys.stdout.write(COMPOSER)
                sys.stdout.flush()
    finally:
        if old:
            termios.tcsetattr(fd, termios.TCSADRAIN, old)


if __name__ == "__main__":
    sys.exit(main())
