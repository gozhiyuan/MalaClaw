#!/usr/bin/env python3
"""Bring up, check and tear down an isolated `orca serve` runtime for the opt-in proof tests.

Never points at a user's own Orca. Everything lives in one new temporary directory that the harness creates and
claims with an ownership record (`.malaclaw-iso-owner.json`: a random run token, who created it, its real path
and inode, the Orca CLI it uses). Every command and deletion first re-checks that record and the layout:

  data/   the runtime's own profile (ORCA_USER_DATA_PATH), so its state, sockets and terminal daemon are separate
  home/   HOME for the runtime process
  bin/    the scripted fake agent installed as `claude` and `codex` (regular files, hash-checked)
  zdot/   ZDOTDIR for the runtime's terminal shells: the fake agents first on PATH, no user shell rc files
  repo/   a throwaway git repository registered as the runtime's only project
  work/   the only place a fake agent may write; the proofs keep their MalaClaw homes and stages here, and every
          fake process keeps its lease file under work/.leases
  mcbin/  an `orca` wrapper for MalaClaw that goes through `wrapper_main` (the same checks as every other call)
  ctl/    the serve keeper's state and the files that ask it to stop or crash serve

Processes. The harness signals only its own direct children, through their Popen handles: the keeper
(`runtime.py keep DIR`) starts the runtime as its child and is the only thing that ever signals it. The first
start goes through the `orca serve` launcher (it installs the runtime into the profile; SIGINT to it is
forwarded to the runtime). Every later start runs the runtime directly with Orca's bundled node, bypassing the
launcher, which only re-spawns the runtime and forwards signals: a launcher killed outright would orphan a
runtime that nothing may then signal. Everything
else stops through the runtime's own `worker-stop` and `terminal close`, by deleting the fakes' leases, or by
exiting on its own (the terminal daemon leaves once it has no terminals and no runtime). Teardown then looks for
anything still referring to DIR (`ownership.Observer`): a leftover is reported with its PID and command and
teardown fails closed, keeping DIR. Nothing is ever killed on the strength of an inspection.

Runtime identity. When serve is ready, `bind` records the runtime's id and PID (which must be the serve process
or its descendant) and checks that `orca status` reaches that id. Every later Orca call, from `up`, the wrapper,
the tests and `down` alike, first re-checks that binding (`check_identity`) and refuses on any mismatch.

Usage:  runtime.py up              print the new runtime directory
        runtime.py verify DIR
        runtime.py down DIR        stop DIR's runtime through Orca and its keeper, wait, then delete DIR
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from ownership import TOKEN_VAR, Observer, ScanError, describe, read_proc  # noqa: E402

FAKE_AGENT = HERE.parent / "fakes" / "fake_orca_agent.py"
ORCA_CLI = os.environ.get("MALACLAW_ORCA_APP_CLI", "/Applications/Orca.app/Contents/Resources/bin/orca")
PREFIX = "malaclaw-iso."
OWNER_FILE = ".malaclaw-iso-owner.json"
CREATED_BY = "malaclaw isolated-orca harness"
LAYOUT = ("data", "home", "tmp", "bin", "zdot", "repo", "logs", "mcbin", "tools", "work", "ctl")
AGENTS = ("claude", "codex")
# The Orca version these proofs were last run and passed against. A runtime from another version is refused
# until the proofs are rerun on it and this pin is moved (MALACLAW_ISOLATED_ORCA_VERSION overrides it for that
# rerun only).
PINNED_ORCA_VERSION = os.environ.get("MALACLAW_ISOLATED_ORCA_VERSION", "1.4.308")
SYSTEM_PATH = ("/usr/bin", "/bin", "/usr/sbin", "/sbin")
# Provider and forge credentials the runtime must never see (the environment is built from scratch anyway).
CREDENTIAL_PREFIXES = ("ANTHROPIC_", "OPENAI_", "CLAUDE_CODE_", "CODEX_", "AWS_", "GOOGLE_", "AZURE_",
                       "GITHUB_TOKEN", "GH_TOKEN", "OPENROUTER_")
LEASES = "work/.leases"
KEEPER_TTL = 6 * 3600  # the keeper stops serve by itself after this long


class IsolationError(RuntimeError):
    """The runtime could not be shown to be isolated; nothing more may run against it."""


# -- gate -------------------------------------------------------------------------------------------

def gate(environ=os.environ) -> str | None:
    """Why the harness must not touch Orca in this environment, or None when it may."""
    if environ.get("CI"):
        return "CI is set: the isolated-runtime harness never runs in CI"
    return None


def _refuse_in_ci() -> None:
    why = gate()
    if why:
        raise IsolationError(why)


# -- the root ---------------------------------------------------------------------------------------

def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _real_dir(path: Path) -> os.stat_result:
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise IsolationError(f"{path} is not a real directory (symlink or other file)")
    return st


def record(root: Path) -> dict:
    """The ownership record inside ROOT, after checking it and the layout; raise when anything is off."""
    _refuse_in_ci()
    given = Path(root)
    if not given.is_absolute():
        raise IsolationError(f"{given} is not an absolute path")
    if os.path.islink(given):  # a link to a runtime is not the runtime the harness created
        raise IsolationError(f"{given} is a symlink, not the runtime directory itself")
    real = Path(os.path.realpath(given))
    if not real.name.startswith(PREFIX):
        raise IsolationError(f"{real} is not an isolated runtime directory")
    st = _real_dir(real)
    if st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077:
        raise IsolationError(f"{real} is not private to this user")
    rec_path = real / OWNER_FILE
    try:
        rst = os.lstat(rec_path)
    except FileNotFoundError:
        raise IsolationError(f"{real} has no ownership record; the harness did not create it") from None
    if not stat.S_ISREG(rst.st_mode):
        raise IsolationError(f"{rec_path} is not a regular file")
    try:
        rec = json.loads(rec_path.read_text())
    except ValueError:
        raise IsolationError(f"{rec_path} is unreadable") from None
    if (rec.get("created_by") != CREATED_BY or rec.get("realpath") != str(real)
            or rec.get("dev") != st.st_dev or rec.get("ino") != st.st_ino or rec.get("uid") != os.getuid()
            or not isinstance(rec.get("token"), str) or len(rec["token"]) < 32
            or not isinstance(rec.get("cli"), str)):
        raise IsolationError(f"{real}'s ownership record does not match this directory")
    for name in LAYOUT:
        _real_dir(real / name)
        if os.path.realpath(real / name) != str(real / name):
            raise IsolationError(f"{real / name} resolves outside the runtime directory")
    return rec


def _root(root: Path) -> Path:
    return Path(record(root)["realpath"])


def observer(root: Path) -> Observer:
    rec = record(root)
    return Observer(Path(rec["realpath"]), rec["token"])


def clean_env(root: Path, **extra: str) -> dict:
    """The only environment the runtime and its CLI calls see: built from scratch, with the run token."""
    rec = record(root)
    root = Path(rec["realpath"])
    env = {"HOME": str(root / "home"), "USER": os.environ.get("USER", "user"), "LOGNAME": os.environ.get("USER", "user"),
           "SHELL": "/bin/zsh", "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "TMPDIR": str(root / "tmp") + "/",
           "PATH": ":".join([str(root / "bin"), *SYSTEM_PATH]), "ORCA_USER_DATA_PATH": str(root / "data"),
           "ORCA_SERVE_RUNTIME": "orcad", "ZDOTDIR": str(root / "zdot"),
           "FAKE_ORCA_AGENT_LOG": str(root / "logs" / "agent.jsonl"),
           "FAKE_ORCA_AGENT_ROOT": str(root / "work"), "FAKE_ORCA_AGENT_LEASES": str(root / LEASES),
           "FAKE_ORCA_AGENT_ORCA": str(root / "mcbin" / "orca"),
           TOKEN_VAR: rec["token"]}
    env.update(extra)
    return env


def meta(root: Path) -> dict:
    p = _root(root) / "runtime.json"
    return json.loads(p.read_text()) if p.exists() else {}


def _save_meta(root: Path, **fields) -> None:
    m = meta(root)
    m.update(fields)
    (_root(root) / "runtime.json").write_text(json.dumps(m, indent=1))


def _write_json(path: Path, data: dict) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=1))
    os.replace(tmp, path)


def _read_json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


# -- process observation (portable `ps`; nothing here signals) --------------------------------------

def _ps_row(pid: int) -> tuple[int, str] | None:
    """(ppid, state) of a live, non-zombie process, or None."""
    p = subprocess.run(["ps", "-o", "ppid=,stat=", "-p", str(pid)], capture_output=True, text=True)
    parts = p.stdout.split()
    if p.returncode != 0 or len(parts) < 2 or not parts[0].isdigit() or parts[1].startswith("Z"):
        return None
    return int(parts[0]), parts[1]


def alive(pid: int) -> bool:
    return bool(pid) and _ps_row(pid) is not None


def _proc_id(pid: int) -> tuple[int, str, str] | None:
    """(ppid, start time, command) of a live process, or None."""
    p = subprocess.run(["ps", "-ww", "-o", "ppid=,lstart=,command=", "-p", str(pid)], capture_output=True, text=True)
    parts = p.stdout.strip().split(None, 6)
    if p.returncode != 0 or len(parts) < 7 or not parts[0].isdigit() or not alive(pid):
        return None
    return int(parts[0]), " ".join(parts[1:6]), parts[6]


def _descends(pid: int, ancestor: int) -> bool:
    for _ in range(64):
        if pid == ancestor:
            return True
        row = _ps_row(pid)
        if row is None or row[0] <= 1:
            return False
        pid = row[0]
    return False


# -- the Orca CLI -------------------------------------------------------------------------------------

SOURCE_ENV = ("ORCA_RUNTIME_SOURCE_ID", "ORCA_RUNTIME_SOURCE_INCARNATION", "ORCA_RUNTIME_SOURCE_PROFILE_PATH")
# Never passed through to a pinned call: they would select another (remote) runtime or another profile.
REDIRECT_ENV = ("ORCA_PAIRING_CODE", "ORCA_REMOTE_PAIRING", "ORCA_ENVIRONMENT", "ORCA_USER_DATA_PATH", *SOURCE_ENV)


PIN_DIR = "pin"  # the runtime file exactly as `bind` verified it: the only profile the CLI is pointed at


def _write_pin(root: Path, raw: bytes) -> str:
    """Store the verified runtime file bytes as pin/orca-runtime.json (0600, no symlinks); return their hash."""
    d = _root(root) / PIN_DIR
    if not d.exists():
        d.mkdir(mode=0o700)
    if d.is_symlink() or not d.is_dir():
        raise IsolationError(f"{d} is not a real directory")
    tmp = d / f".orca-runtime.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(raw)
    os.replace(tmp, d / "orca-runtime.json")
    return hashlib.sha256(raw).hexdigest()


PIN_MAX_BYTES = 64 * 1024  # a runtime file is well under 1 KiB


def _read_pin(root: Path) -> bytes:
    """The pinned runtime file's bytes. The pin directory is opened without following links, the file relative to
    it without following links and without blocking; it must be a regular file of at most PIN_MAX_BYTES."""
    dfd = fd = -1
    try:
        dfd = os.open(root / PIN_DIR, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        fd = os.open("orca-runtime.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dfd)
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise IsolationError("the pinned runtime file is not a regular file")
        if st.st_size > PIN_MAX_BYTES:
            raise IsolationError(f"the pinned runtime file is larger than {PIN_MAX_BYTES} bytes")
        raw = os.read(fd, PIN_MAX_BYTES + 1)
        if len(raw) > PIN_MAX_BYTES:
            raise IsolationError(f"the pinned runtime file is larger than {PIN_MAX_BYTES} bytes")
        return raw
    except OSError as e:
        raise IsolationError(f"the pinned runtime file cannot be read: {e}") from e
    finally:
        for d in (fd, dfd):
            if d >= 0:
                os.close(d)


def pin(root: Path, env: dict) -> dict:
    """`env` that pins an Orca CLI call to the runtime `bind` verified. The CLI is pointed at pin/, which holds
    only the runtime file as it was verified, so it connects to that runtime's own endpoint (its unix socket or
    127.0.0.1 port) and authenticates with that runtime's token: a runtime started later has a new token and is
    refused as unauthorized. The runtime-source stamp makes the CLI put `expectedRuntimeSource: {sourceId,
    runtimeId}` into the same authenticated request, and the runtime refuses it ("Nothing was run") unless it is
    that installation and that runtime id. Remote routing variables are dropped."""
    root = _root(root)
    b = meta(root).get("binding") or {}
    src, want = b.get("source"), b.get("pin_sha256")
    if not src or not want:
        raise IsolationError("the runtime was never bound and pinned; refusing an unpinned call")
    raw = _read_pin(root)
    if hashlib.sha256(raw).hexdigest() != want:
        raise IsolationError("the pinned runtime file changed since bind; refusing the call")
    out = {k: v for k, v in env.items() if k not in REDIRECT_ENV}
    out.update({"ORCA_USER_DATA_PATH": str(root / PIN_DIR), "ORCA_RUNTIME_SOURCE_PROFILE_PATH": str(root / PIN_DIR),
                "ORCA_RUNTIME_SOURCE_ID": src["sourceId"], "ORCA_RUNTIME_SOURCE_INCARNATION": src["incarnation"]})
    return out


def _cli(root: Path, *args: str, env: dict | None = None, timeout: float = 90,
         pinned: bool = True) -> tuple[int, dict, str]:
    rec = record(root)
    env = env or clean_env(root)
    p = subprocess.run([rec["cli"], *args, "--json"], env=pin(root, env) if pinned else env, capture_output=True,
                       text=True, timeout=timeout, stdin=subprocess.DEVNULL, cwd=rec["realpath"])
    try:
        data = json.loads(p.stdout)
    except ValueError:
        data = {}
    return p.returncode, data, p.stderr


def orca(root: Path, *args: str, timeout: float = 90) -> tuple[int, dict, str]:
    """Run the real orca CLI against this runtime only, after re-checking its identity."""
    check_identity(root)
    return _cli(root, *args, timeout=timeout)


def coordinator_orca(root: Path, *args: str, timeout: float = 90) -> tuple[int, dict, str]:
    """An orchestration call made as the runtime's coordinator terminal, after re-checking its identity."""
    check_identity(root)
    env = clean_env(root, ORCA_TERMINAL_HANDLE=meta(root)["coordinator"])
    return _cli(root, "orchestration", *args, env=env, timeout=timeout)


# -- runtime identity ---------------------------------------------------------------------------------

def _runtime_file(root: Path) -> dict:
    return _read_json(_root(root) / "data" / "orca-runtime.json") or {}


def _identity(root: Path) -> dict:
    """What identifies the runtime the profile points the CLI at: its id, pid, start time, endpoints, and a hash
    of its auth token (the token is kept only in the profile and in the pinned copy, both inside the root)."""
    return _identity_of(_runtime_file(root))


def _identity_of(info: dict) -> dict:
    ident = {k: info[k] for k in ("runtimeId", "pid", "startedAt", "transports") if k in info}
    if isinstance(info.get("authToken"), str):
        ident["authToken_sha256"] = hashlib.sha256(info["authToken"].encode()).hexdigest()
    return ident


def _private_endpoints(root: Path, transports) -> str | None:
    """Why the endpoints are not this runtime's private ones, or None: a unix socket inside data/ and a
    websocket on 127.0.0.1 at the port the harness chose, and nothing else."""
    root = _root(root)
    if not isinstance(transports, list) or not transports:
        return "no transports"
    port = meta(root).get("port")
    for t in transports:
        kind, ep = (t or {}).get("kind"), str((t or {}).get("endpoint", ""))
        if kind == "unix":
            if os.path.dirname(os.path.realpath(ep)) != str(root / "data"):
                return f"unix socket {ep!r} is not inside {root / 'data'}"
        elif kind == "websocket":
            if ep != f"ws://127.0.0.1:{port}":
                return f"websocket {ep!r} is not ws://127.0.0.1:{port}"
        else:
            return f"unexpected transport {kind!r}"
    return None


def runtime_pid(root: Path) -> int | None:
    pid = _runtime_file(root).get("pid")
    return int(pid) if isinstance(pid, int) or (isinstance(pid, str) and pid.isdigit()) else None


def _status(root: Path) -> dict:
    _rc, status, _err = _cli(root, "status", timeout=60, pinned=False)  # read-only
    return status


def _status_id(root: Path) -> str | None:
    return (_status(root).get("_meta") or {}).get("runtimeId")


def _find_key(data, key: str):
    if isinstance(data, dict):
        if isinstance(data.get(key), str):
            return data[key]
        data = list(data.values())
    if isinstance(data, list):
        for v in data:
            found = _find_key(v, key)
            if found:
                return found
    return None


STATUS_PROBE = """
const dir = process.env.ORCA_CLI_DIR;
const { RuntimeClient } = await import(dir + '/runtime/client.js');
const r = await new RuntimeClient(undefined, 15000, null, null).call('status.get');
console.log(JSON.stringify({ runtimeId: r._meta?.runtimeId ?? null,
                             installationId: (r.result ?? r).hostDescriptor?.installationId ?? null }));
process.exit(0);
"""


def _installation_id(root: Path, status: dict) -> str | None:
    """The installation id the runtime reports for its profile (the source id the CLI's fence checks)."""
    found = _find_key(status, "installationId")
    if found:
        return found
    out = _node_probe(root, "status-probe.mjs", STATUS_PROBE) or {}
    return out.get("installationId") if out.get("runtimeId") == (status.get("_meta") or {}).get("runtimeId") else None


def bind(root: Path) -> dict:
    """Record the identity of the runtime the keeper just started: its id and PID from the profile's runtime
    file, the PID being serve's own or a descendant's, and `orca status` reaching that id."""
    root = _root(root)
    k = keeper(root)
    if not k or not serve_running(root):
        raise IsolationError("no serve process of this directory's keeper is running")
    ident = _identity(root)
    rid, rpid = ident.get("runtimeId"), runtime_pid(root)
    if not rid or not rpid:
        raise IsolationError("the profile's runtime file names no runtime id and pid")
    why = _private_endpoints(root, ident.get("transports"))
    if why:
        raise IsolationError(f"the runtime is not on its private endpoints: {why}")
    if not _descends(rpid, k["serve"]):
        raise IsolationError(f"runtime pid {rpid} is not the serve process {k['serve']} or its descendant")
    status = _status(root)
    seen = (status.get("_meta") or {}).get("runtimeId")
    if seen != rid:
        raise IsolationError(f"`orca status` reaches runtime {seen!r}, not {rid!r}")
    installation = _installation_id(root, status)
    if not installation:
        raise IsolationError("the runtime does not report its installation id; calls could not be pinned to it")
    launch = meta(root).get("keeper_launch") or {}
    if launch.get("keeper_pid") != k["keeper"] or _keeper_problem(root, {**launch, "serve_pid": k["serve"]}):
        raise IsolationError(f"keeper {k['keeper']} is not the keeper this harness launched")
    raw = (root / "data" / "orca-runtime.json").read_bytes()
    try:
        same = _identity_of(json.loads(raw)) == ident
    except ValueError:
        same = False
    if not same:
        raise IsolationError("the runtime file changed while it was being bound")
    binding = {"identity": ident, "serve_pid": k["serve"], "keeper_pid": k["keeper"],
               "keeper_start": launch["keeper_start"], "keeper_argv": launch["keeper_argv"],
               "pin_sha256": _write_pin(root, raw),
               "bound_at": time.time(), "source": {"sourceId": installation, "incarnation": rid}}
    _save_meta(root, binding=binding)
    return binding


def check_identity(root: Path) -> dict:
    """Refuse unless the runtime is still the one `bind` recorded: same keeper and serve process, same runtime
    file values, runtime PID still under serve, and `orca status` still reaching the same id."""
    root = _root(root)
    b = meta(root).get("binding")
    if not b:
        raise IsolationError("the runtime was never bound; refusing to call it")
    why = _keeper_problem(root, b)  # first: a dead keeper means nobody can stop the runtime any more
    if why:
        raise IsolationError(why)
    k = keeper(root)
    if not k or k.get("serve") != b["serve_pid"] or not serve_running(root):
        raise IsolationError("the bound serve process is not running under this directory's keeper")
    ident = _identity(root)
    if ident != b["identity"]:
        changed = sorted(k for k in set(ident) | set(b["identity"]) if ident.get(k) != b["identity"].get(k))
        raise IsolationError(f"runtime identity mismatch: {changed} changed since the runtime was bound")
    if not _descends(int(ident["pid"]), b["serve_pid"]):
        raise IsolationError("the runtime process is no longer under the bound serve process")
    seen = _status_id(root)
    if seen != ident["runtimeId"]:
        raise IsolationError(f"runtime identity mismatch: `orca status` reaches {seen!r}, bound "
                             f"{ident['runtimeId']!r}")
    return b


# -- the serve keeper: the only thing that ever signals serve, through its Popen handle ---------------

def _keeper_argv(root: Path) -> list[str]:
    return [sys.executable, str(HERE / "runtime.py"), "keep", str(_root(root))]


def _is_keeper_command(root: Path, command: str, argv: list[str] | None = None) -> bool:
    """Whether `command` (ps output: argv joined by single spaces) runs the keeper's arguments: everything after
    the interpreter, compared as one string so spaces inside the paths are kept. The interpreter itself is not
    compared, since a Python launcher may re-exec it under another path after the child was opened."""
    tail = " ".join((argv or _keeper_argv(root))[1:])
    return command == tail or command.endswith(" " + tail)


def _keeper_problem(root: Path, b: dict) -> str | None:
    """Why the bound keeper is not (still) the parent of the bound serve process, or None."""
    kid = _proc_id(b["keeper_pid"])
    if kid is None:
        return f"the bound keeper {b['keeper_pid']} is gone; nothing may call or stop the runtime"
    if kid[1] != b.get("keeper_start") or not _is_keeper_command(root, kid[2], b.get("keeper_argv")):
        return f"pid {b['keeper_pid']} is no longer the bound keeper"
    sid = _proc_id(b["serve_pid"])
    if sid is None or sid[0] != b["keeper_pid"]:
        return f"the serve process {b['serve_pid']} is no longer the bound keeper's child"
    return None


def keeper(root: Path) -> dict | None:
    return _read_json(_root(root) / "ctl" / "keeper.json")


def serve_running(root: Path) -> bool:
    root = _root(root)
    k = keeper(root)
    if not k:
        return False
    done = _read_json(root / "ctl" / "exited.json")
    if done and done.get("serve") == k.get("serve"):
        return False
    return alive(k["serve"])


def keeper_main(root: Path) -> int:
    """Run `orca serve` as this process's child and act on ctl/stop and ctl/crash by signalling that child
    through its Popen handle (an unreaped child: its PID cannot have been reused)."""
    _refuse_in_ci()
    rec = record(root)
    real = Path(rec["realpath"])
    ctl = real / "ctl"
    m = meta(real)
    argv, env = launch_command(real, m.get("launcher", "orca-serve"), m["port"])
    log = open(real / "logs" / f"serve-{time.time_ns()}.log", "w")
    p = subprocess.Popen(argv, env=env, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, cwd=real)
    _write_json(ctl / "keeper.json", {"keeper": os.getpid(), "serve": p.pid, "log": log.name,
                                      "launcher": m.get("launcher", "orca-serve"), "started": time.time()})
    deadline, asked, steps = time.time() + KEEPER_TTL, None, []
    while True:
        rc = p.poll()
        if rc is not None:
            _write_json(ctl / "exited.json", {"serve": p.pid, "returncode": rc, "asked": asked, "signals": steps,
                                              "t": time.time()})
            return 0
        now = time.time()
        if asked is None and (ctl / "crash").exists():
            asked = "crash"
            p.kill()  # SIGKILL, by handle
            steps.append(["SIGKILL", now])
        elif asked is None and ((ctl / "stop").exists() or now > deadline):
            asked = "stop"
            p.send_signal(signal.SIGINT)
            steps.append(["SIGINT", now])
        elif asked == "stop" and len(steps) == 1 and now - steps[0][1] > 60:
            p.terminate()
            steps.append(["SIGTERM", now])
        elif asked == "stop" and len(steps) == 2 and now - steps[1][1] > 20:
            p.kill()
            steps.append(["SIGKILL", now])
        time.sleep(0.2)


def _artifacts(root: Path) -> tuple[Path, Path, str] | None:
    """The runtime Orca installed into this profile: (bundled node, orcad-server.js, version), or None."""
    base = _root(root) / "data" / "orcad-artifacts"
    nodes = sorted(base.glob("*/runtimes/node-*/bin/node"))
    servers = sorted(base.glob("*/*/orcad-server.js"))
    if len(nodes) != 1 or len(servers) != 1:
        return None
    for f in (nodes[0], servers[0]):
        st = os.lstat(f)
        if not stat.S_ISREG(st.st_mode) or os.path.realpath(f) != str(f):
            raise IsolationError(f"{f} is not a regular file inside the profile")
    return nodes[0], servers[0], servers[0].parent.name


def launch_command(root: Path, launcher: str, port: int) -> tuple[list[str], dict]:
    """How the keeper starts the runtime. "orca-serve": the `orca serve` launcher (used for the first start,
    which installs the runtime into the profile). "direct": the runtime itself, Orca's bundled node running
    orcad-server.js with the arguments and environment `orca serve` gives it, so the runtime is the keeper's
    own child and can be stopped (SIGINT) or crashed (SIGKILL) through the Popen handle. The launcher only
    re-spawns the runtime and forwards SIGINT/SIGTERM to it; a direct start bypasses exactly that."""
    rec = record(root)
    real = Path(rec["realpath"])
    env = clean_env(real)
    if launcher == "orca-serve":
        return [rec["cli"], "serve", "--port", str(port), "--bind", "127.0.0.1", "--no-pairing"], env
    if launcher != "direct":
        raise IsolationError(f"unknown launcher {launcher!r}")
    found = _artifacts(real)
    if not found:
        raise IsolationError("the profile has no installed runtime; start it once through orca serve first")
    node, server, version = found
    resources = Path(os.path.realpath(rec["cli"])).parent.parent
    env.update({"ORCA_USER_DATA": str(real / "data"), "ORCA_VERSION": version, "ORCA_NODE_OPTIONS": "",
                "ORCA_NODE_REPL_EXTERNAL_MODULE": "", "ORCA_SERVE_APPIMAGE": "", "ORCA_SERVE_SUPERVISED": "",
                "ORCA_SPEECH_RECOGNIZER_DIR": str(resources / "node_modules")})
    return [str(node), str(server), "--bind", "127.0.0.1", "--port", str(port), "--no-pairing",
            "--web-client-root", str(resources / "app.asar.unpacked" / "out" / "renderer")], env


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


KEEPERS: dict[str, subprocess.Popen] = {}  # keeper handles this process created (never signalled here)


def start_serve(root: Path, timeout: float = 120, launcher: str | None = None) -> int:
    """Start the runtime under a new keeper, wait until it is ready, and bind its identity; return the pid of
    the keeper's child. The launcher defaults to "direct" once the profile has an installed runtime."""
    root = _root(root)
    if serve_running(root):
        raise IsolationError("a serve process of this directory is already running")
    for name in ("stop", "crash", "exited.json", "keeper.json"):
        (root / "ctl" / name).unlink(missing_ok=True)
    port = meta(root).get("port") or _free_port()
    launcher = launcher or ("direct" if _artifacts(root) else "orca-serve")
    _save_meta(root, port=port, launcher=launcher)
    klog = open(root / "logs" / "keeper.log", "a")
    argv = _keeper_argv(root)
    kp = subprocess.Popen(argv, env=clean_env(root),
                          stdout=klog, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, cwd=root,
                          start_new_session=True)
    KEEPERS[str(root)] = kp
    # Our own unreaped child, so its pid cannot have been reused. Right after exec, ps may show no row for it yet,
    # or only the process name, e.g. "(python3.12)", until the arguments can be read: while the child is still
    # alive, wait briefly for both.
    until, kid = time.time() + 10, _proc_id(kp.pid)
    while (kid is None or not _is_keeper_command(root, kid[2], argv)) and kp.poll() is None \
            and time.time() < until:
        time.sleep(0.05)
        kid = _proc_id(kp.pid) if kp.poll() is None else None
    if kid is None or not _is_keeper_command(root, kid[2], argv):
        raise IsolationError(f"the keeper exited at once or runs something else ({kid}); see logs/keeper.log")
    # The argv list of the child we opened, kept as a list so spaces inside paths survive.
    _save_meta(root, keeper_launch={"keeper_pid": kp.pid, "keeper_start": kid[1], "keeper_argv": argv})
    deadline = time.time() + timeout
    while time.time() < deadline:
        k = keeper(root)
        if k and "Orca server ready" in Path(k["log"]).read_text(errors="replace"):
            _save_meta(root, serve_pid=k["serve"], serve_log=k["log"])
            try:
                bind(root)
            except IsolationError:
                stop_serve(root)
                raise
            return k["serve"]
        if kp.poll() is not None or (root / "ctl" / "exited.json").exists():
            break
        time.sleep(0.3)
    if serve_running(root):
        stop_serve(root)
    raise IsolationError(f"orca serve did not become ready; see {root / 'logs'}")


def _ask_keeper(root: Path, what: str, timeout: float) -> dict:
    root = _root(root)
    k = keeper(root)
    if not k or not serve_running(root):
        return _read_json(root / "ctl" / "exited.json") or {}
    launch = meta(root).get("keeper_launch") or {}
    why = (_keeper_problem(root, {**launch, "serve_pid": k["serve"]}) if launch.get("keeper_pid") == k.get("keeper")
           else "this keeper was not launched by the harness")
    if why:  # nobody would read the request: report instead of waiting
        raise IsolationError(f"cannot ask the keeper to {what}: {why}; the runtime is left running, not signalled")
    (root / "ctl" / what).touch()
    deadline = time.time() + timeout
    while time.time() < deadline:
        done = _read_json(root / "ctl" / "exited.json")
        if done and done.get("serve") == k["serve"]:
            return done
        time.sleep(0.3)
    raise IsolationError(f"serve {k['serve']} did not end after asking its keeper to {what}")


def stop_serve(root: Path, timeout: float = 120) -> dict:
    """Ask the keeper to stop serve (SIGINT, then TERM and KILL, all through its Popen handle) and wait."""
    return _ask_keeper(root, "stop", timeout)


def crash_serve(root: Path, timeout: float = 30) -> dict:
    """Ask the keeper to SIGKILL serve through its Popen handle, as a crash would end it, and wait."""
    return _ask_keeper(root, "crash", timeout)


def _delete_leases(root: Path, under: Path | None = None) -> int:
    """Delete every lease file under work/ (or `under`, inside it); the fakes then leave by themselves."""
    root = _root(root)
    base = Path(os.path.realpath(under)) if under else root / "work"
    if base != root / "work" and root / "work" not in base.parents:
        raise IsolationError(f"{base} is not inside {root / 'work'}")
    n = 0
    for dirpath, _dirs, files in os.walk(base):  # does not follow symlinked directories
        for f in files:
            if f.endswith(".lease"):
                os.unlink(os.path.join(dirpath, f))
                n += 1
    return n


def wait_quiet(root: Path, timeout: float, obs: Observer | None = None) -> list:
    """Wait for nothing to refer to DIR any more; return what is still there (never signalled)."""
    obs = obs or observer(root)
    deadline = time.time() + timeout
    while True:
        left = obs.leftovers()
        if not left or time.time() > deadline:
            return left
        time.sleep(1)


# -- profile settings -------------------------------------------------------------------------------

def _set_agent_override(root: Path) -> None:
    """Point the profile's `claude`/`codex` command setting at the fakes (the runtime must be stopped)."""
    root = _root(root)
    if serve_running(root):
        raise IsolationError("the runtime must be stopped before its settings are edited")
    db = root / "data" / "profiles" / "local-default" / "profile-state.db"
    if os.path.realpath(db) != str(db) or not db.is_file():
        raise IsolationError(f"{db} is not the runtime's own profile database")
    c = sqlite3.connect(db)
    try:
        payload, rev, digest = c.execute("SELECT payload, revision, content_hash FROM profile_state_documents "
                                         "WHERE domain='settings'").fetchone()
        if hashlib.sha256(payload.encode()).hexdigest() != digest:
            raise IsolationError("unexpected settings document format")
        s = json.loads(payload)
        s["agentCmdOverrides"] = {name: str(root / "bin" / name) for name in AGENTS}
        new = json.dumps(s, separators=(",", ":"))
        # A document revision may not exceed the profile's, so the two move together to the next revision.
        profile_rev = int(c.execute("SELECT value FROM profile_state_meta WHERE key='revision'").fetchone()[0])
        nxt = max(rev, profile_rev) + 1
        c.execute("UPDATE profile_state_documents SET payload=?, content_hash=?, revision=?, updated_at=? "
                  "WHERE domain='settings'", (new, hashlib.sha256(new.encode()).hexdigest(), nxt,
                                              int(time.time() * 1000)))
        c.execute("UPDATE profile_state_meta SET value=? WHERE key='revision'", (str(nxt),))
        c.commit()
    finally:
        c.close()


SETTINGS_PROBE = """
const dir = process.env.ORCA_CLI_DIR;
const { RuntimeClient } = await import(dir + '/runtime/client.js');
const r = await new RuntimeClient(undefined, 15000, null, null).call('settings.get');
console.log(JSON.stringify(((r.result ?? r).settings ?? {}).agentCmdOverrides ?? null));
process.exit(0);
"""


def _node_probe(root: Path, name: str, script: str):
    """Run a read-only script against the runtime with Orca's own RuntimeClient and bundled node."""
    root = _root(root)
    nodes = sorted((root / "data" / "orcad-artifacts").glob("*/runtimes/node-*/bin/node"))
    cli_dir = Path(os.path.realpath(record(root)["cli"])).parent.parent / "app.asar.unpacked" / "out" / "cli"
    if not nodes or not cli_dir.is_dir():
        return None
    probe = root / "tools" / name
    probe.write_text(script)
    p = subprocess.run([str(nodes[0]), str(probe)], env=clean_env(root, ORCA_CLI_DIR=str(cli_dir)),
                       capture_output=True, text=True, timeout=60)
    try:
        return json.loads(p.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return None


def _agent_override(root: Path) -> dict | None:
    return _node_probe(root, "settings-probe.mjs", SETTINGS_PROBE)


# -- setup ------------------------------------------------------------------------------------------

def scaffold(root: Path) -> dict:
    """Claim a directory the caller just created (empty, private): write the ownership record and layout."""
    _refuse_in_ci()
    real = Path(os.path.realpath(root))
    st = _real_dir(real)
    if not real.name.startswith(PREFIX) or any(real.iterdir()):
        raise IsolationError(f"{real} is not a new, empty runtime directory")
    os.chmod(real, 0o700)
    rec = {"created_by": CREATED_BY, "realpath": str(real), "dev": st.st_dev, "ino": st.st_ino,
           "uid": os.getuid(), "token": secrets.token_hex(24), "created_at": time.time(),
           "fake_sha256": _sha256(FAKE_AGENT), "cli": ORCA_CLI}
    for d in LAYOUT:
        (real / d).mkdir()
    (real / LEASES).mkdir()
    (real / OWNER_FILE).write_text(json.dumps(rec, indent=1))
    for name in AGENTS:  # copies, so the agent process is named like the real one
        shutil.copyfile(FAKE_AGENT, real / "bin" / name)
        (real / "bin" / name).chmod(0o755)
    rc = (f"# isolated runtime shell: fake agents only\nexport PATH=\"{real / 'bin'}:{':'.join(SYSTEM_PATH)}\"\n"
          "unfunction claude codex 2>/dev/null\nexport MALACLAW_ISOLATED_SHELL=1\n")
    for name in (".zshrc", ".zprofile"):
        (real / "zdot" / name).write_text(rc)
    (real / "zdot" / ".zshenv").write_text("")
    wrapper = real / "mcbin" / "orca"
    wrapper.write_text(WRAPPER.format(python=sys.executable, here=str(HERE), root=str(real)))
    wrapper.chmod(0o755)
    record(real)
    return rec


# MalaClaw's `orca`: every call goes through `wrapper_main`, with the same gate, record and identity checks as
# the harness's own calls.
WRAPPER = '''#!{python}
"""Isolated Orca runtime wrapper: the real orca CLI, pinned to one verified runtime."""
import sys
sys.path.insert(0, {here!r})
import runtime
sys.exit(runtime.wrapper_main({root!r}, sys.argv[1:]))
'''


PASSTHROUGH_ENV = ("ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY")

# The only argument forms the wrapper forwards: what MalaClaw's Orca adapter and the fake agent send. Each flag
# takes one value (True) or none (False); every flag at most once; nothing positional; no `--flag=value`.
ALLOWED_ARGS = {
    "worker-list": {"--run": True, "--terminal-state": True, "--environment": True, "--cursor": True},
    "worker-show": {"--dispatch": True, "--full": False},
    "brief": {"--dispatch": True},
    "worker-read": {"--dispatch": True, "--source": True, "--limit": True},
    "task-create": {"--spec-file": True, "--task-title": True, "--run": True},
    "worker-start": {"--task": True, "--worktree": True, "--agent": True, "--model": True, "--run": True,
                     "--retry-of": True, "--retry-request": True},
    "worker-stop": {"--dispatch": True},
    "worker-abandon": {"--dispatch": True},
    "send": {"--from": True, "--type": True, "--subject": True, "--body": True, "--task-id": True,
             "--dispatch-id": True, "--outcome": True},
}
# Selectors a launch must always carry (the adapter and the harness always send all four).
REQUIRED_ARGS = {"worker-start": {"--task", "--worktree", "--agent", "--run"}}
FIXED_VALUES = {"--environment": {"local"}, "--terminal-state": {"active"}, "--source": {"terminal"},
                "--type": {"worker_done"}, "--outcome": {"succeeded", "failed"}, "--agent": set(AGENTS)}


def check_args(root: Path, args: list[str]) -> None:
    """Refuse any argument form outside ALLOWED_ARGS before anything is dispatched: no routing option, other
    target or other worktree can get through."""
    real = _root(root)
    if len(args) < 2 or args[0] != "orchestration" or args[1] not in ALLOWED_ARGS:
        raise IsolationError(f"refusing orca arguments outside the allowed forms: {args[:2]}")
    allowed, seen, i = ALLOWED_ARGS[args[1]], set(), 2
    while i < len(args):
        flag = args[i]
        if flag == "--json":
            i += 1
            continue
        if flag not in allowed or flag in seen:
            raise IsolationError(f"refusing orca argument {flag!r} for {args[1]}")
        seen.add(flag)
        if not allowed[flag]:
            i += 1
            continue
        if i + 1 >= len(args) or not args[i + 1] or args[i + 1].startswith("--"):
            raise IsolationError(f"{flag} needs a value")
        value = args[i + 1]
        if flag in FIXED_VALUES and value not in FIXED_VALUES[flag]:
            raise IsolationError(f"refusing {flag} {value!r}")
        if flag == "--worktree" and value != f"path:{real / 'repo'}":
            raise IsolationError(f"refusing --worktree {value!r}: only this runtime's repository")
        if flag == "--spec-file" and real not in Path(os.path.realpath(value)).parents:
            raise IsolationError(f"refusing --spec-file {value!r}: outside the runtime directory")
        i += 2
    missing = sorted(REQUIRED_ARGS.get(args[1], set()) - seen)
    if missing:
        raise IsolationError(f"refusing an incomplete {args[1]}: missing {', '.join(missing)}")


def wrapper_main(root: str, args: list[str]) -> int:
    """Run one orca call for MalaClaw against the bound runtime. faults.json can drop a worker-start reply, or
    hold it before printing so a test can kill MalaClaw in between; a held wrapper holds a lease and leaves when
    the lease is deleted, the hold ends, or its parent dies."""
    try:
        real = _root(Path(root))  # the CI gate and the ownership record
        check_args(real, args)
        check_identity(real)
    except IsolationError as e:
        print(f"isolated orca wrapper: refusing: {e}", file=sys.stderr)
        return 70
    env = clean_env(real)
    # The caller's terminal identity passes through unchanged, as it would for a command run in that terminal.
    env.update({k: os.environ[k] for k in PASSTHROUGH_ENV if k in os.environ})
    env = pin(real, env)  # the call itself is refused by any runtime other than the bound one
    faults = _read_json(real / "faults.json") or {}
    t0 = time.time()
    p = subprocess.run([record(real)["cli"], *args], env=env, capture_output=True, text=True,
                       stdin=subprocess.DEVNULL)
    start = args[:2] == ["orchestration", "worker-start"]  # every start carries its request id
    with open(real / "logs" / "mc-orca-calls.jsonl", "a") as f:
        f.write(json.dumps({"t0": t0, "t1": time.time(), "args": args, "rc": p.returncode,
                            "out": p.stdout[-2000:]}) + "\n")
    if start and faults.get("hold_start_reply"):
        parent = os.getppid()
        lease = real / LEASES / f"wrapper-{os.getpid()}.lease"
        lease.write_text(str(parent))
        (real / "logs" / "start-reply-held").write_text(str(parent))
        until = time.time() + float(faults["hold_start_reply"])
        while time.time() < until and lease.exists() and os.getppid() == parent:
            time.sleep(0.5)
        lease.unlink(missing_ok=True)
        if os.getppid() != parent:
            return 0  # nobody is left to read the reply
    if start and faults.get("drop_start_reply"):
        return 0
    sys.stdout.write(p.stdout)
    sys.stderr.write(p.stderr)
    return p.returncode


def up() -> Path:
    _refuse_in_ci()
    if not Path(ORCA_CLI).exists():
        raise IsolationError(f"no Orca CLI at {ORCA_CLI}")
    root = Path(os.path.realpath(tempfile.mkdtemp(prefix=PREFIX)))
    scaffold(root)
    try:
        check_agents(root)
        start_serve(root, launcher="orca-serve")  # installs the runtime, creates the profile; bound first
        stop_serve(root)
        left = wait_quiet(root, 120)  # the terminal daemon leaves by itself once idle; it must restart
        if left:
            raise IsolationError(f"runtime processes did not leave after the first start: {describe(left)}")
        _set_agent_override(root)
        start_serve(root, launcher="direct")  # from here on the runtime is the keeper's own child
        for args in (["init", "-q", "-b", "main"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid",
                                                    "commit", "-q", "--allow-empty", "-m", "init"]):
            subprocess.run(["git", *args], cwd=root / "repo", check=True, env=clean_env(root))
        rc, data, err = orca(root, "repo", "add", "--path", str(root / "repo"))
        if rc != 0:
            raise IsolationError(f"repo add failed: {err or data}")
        rc, data, err = orca(root, "terminal", "create", "--worktree", f"path:{root / 'repo'}", "--title",
                             "coordinator", "--keep-open")
        if rc != 0:
            raise IsolationError(f"terminal create failed: {err or data}")
        _save_meta(root, dir=str(root), coordinator=data["result"]["terminal"]["handle"],
                   worktree=str(root / "repo"))
        rc, data, err = coordinator_orca(root, "run-create", "--objective", "malaclaw isolated proofs")
        if rc != 0:
            raise IsolationError(f"run-create failed: {err or data}")
        _save_meta(root, run=data["result"]["runId"], orca_version=_version(root))
        verify(root)
    except BaseException:
        if serve_running(root):
            stop_serve(root)
        raise
    return root


def _version(root: Path) -> str:
    return subprocess.run([record(root)["cli"], "--version"], capture_output=True, text=True).stdout.strip()


def check_agents(root: Path, *, system_path: tuple[str, ...] = SYSTEM_PATH) -> dict:
    """The fake agents: regular executable files inside DIR with the expected content, and no real agent on the
    runtime's PATH. Raise otherwise."""
    rec = record(root)
    real = Path(rec["realpath"])
    expected = rec["fake_sha256"]
    if _sha256(FAKE_AGENT) != expected:
        raise IsolationError("the fake agent source changed since this runtime was created")
    out = {}
    for name in AGENTS:
        p = real / "bin" / name
        st = os.lstat(p)
        if not stat.S_ISREG(st.st_mode):
            raise IsolationError(f"{p} is not a regular file (symlink or other)")
        if os.path.realpath(p) != str(p):
            raise IsolationError(f"{p} resolves outside the runtime directory")
        if not st.st_mode & stat.S_IXUSR:
            raise IsolationError(f"{p} is not executable")
        digest = _sha256(p)
        if digest != expected:
            raise IsolationError(f"{p} does not match the fake agent (sha256 {digest})")
        out[name] = str(p)
    for d in system_path:  # the runtime's PATH is bin/ then these: no real agent may be reachable there
        for name in AGENTS:
            if os.path.lexists(Path(d) / name):
                raise IsolationError(f"a real `{name}` is reachable on the runtime PATH at {d}/{name}")
    leaked = [k for k in clean_env(real) if k.startswith(CREDENTIAL_PREFIXES)]
    if leaked:
        raise IsolationError(f"credential variables in the runtime environment: {leaked}")
    return out


def _launch_probe(root: Path) -> dict:
    """Start one worker per agent through `worker-start --agent` and check that the process Orca launched is
    the fake in bin/ (path and content hash reported by the process itself)."""
    root = _root(root)
    m = meta(root)
    expected = record(root)["fake_sha256"]
    seen = {}
    for agent in AGENTS:
        check_agents(root)  # immediately before each launch
        nonce = secrets.token_hex(8)
        spec = root / "tools" / f"probe-{agent}-{nonce}.md"
        spec.write_text(f"Launch probe.\n\nFAKE-AGENT: {json.dumps({'probe': nonce})}\n")
        rc, data, err = coordinator_orca(root, "task-create", "--spec-file", str(spec), "--task-title",
                                         f"launch-probe-{agent}", "--run", m["run"])
        task = (data.get("result") or {}).get("taskId")
        if rc != 0 or not task:
            raise IsolationError(f"launch probe task-create failed: {err or data}")
        rc, data, err = coordinator_orca(root, "worker-start", "--task", task, "--worktree",
                                         f"path:{m['worktree']}", "--agent", agent, "--run", m["run"],
                                         timeout=150)
        dispatch = (data.get("result") or {}).get("dispatchId")
        entry = None
        log = root / "logs" / "agent.jsonl"
        for _ in range(60):
            for line in (log.read_text().splitlines() if log.exists() else []):
                e = json.loads(line)
                if e.get("probe") == nonce:
                    entry = e
            if entry:
                break
            time.sleep(0.5)
        if dispatch:
            orca(root, "orchestration", "worker-stop", "--dispatch", dispatch)
        if not entry:
            raise IsolationError(f"the {agent} launch probe never reached the fake agent: {err or data}")
        want = str(root / "bin" / agent)
        if entry.get("exe") != want or entry.get("sha256") != expected:
            raise IsolationError(f"Orca launched {entry.get('exe')!r} (sha256 {entry.get('sha256')}) for "
                                 f"{agent}, not the fake at {want}")
        seen[agent] = {"exe": entry["exe"], "dispatch": dispatch}
    return seen


def verify(root: Path, *, launch: bool = True) -> dict:
    """Prove isolation, or raise: ownership record, fake files and PATH, the bound runtime identity, the
    runtime's environment, agent setting, coordinator shell, and (with `launch`) a real launch of each agent."""
    root = _root(root)
    agents = check_agents(root)
    binding = check_identity(root)  # before anything else talks to the runtime
    version = meta(root).get("orca_version")
    if version != PINNED_ORCA_VERSION:
        raise IsolationError(f"the runtime is Orca {version!r}; these proofs are pinned to {PINNED_ORCA_VERSION}")
    pid = int(binding["identity"]["pid"])
    try:
        info = read_proc(pid)
    except ScanError as e:
        raise IsolationError(f"cannot read the runtime process: {e}") from e
    env = info.text.split() if info else []
    if f"ORCA_USER_DATA_PATH={root / 'data'}" not in env:
        raise IsolationError(f"the runtime process ({pid}) does not use this directory's profile")
    leaked = [w.split("=", 1)[0] for w in env if "=" in w and w.startswith(CREDENTIAL_PREFIXES)]
    if leaked:
        raise IsolationError(f"the runtime process carries credential variables: {leaked}")
    override = _agent_override(root) or {}
    for name in AGENTS:
        if override.get(name) != agents[name]:
            raise IsolationError(f"the {name} command setting is {override.get(name)!r}, not the fake")
    coord = meta(root)["coordinator"]
    token = f"RESOLVE{int(time.time() * 1000)}"
    orca(root, "terminal", "send", "--terminal", coord, "--text",
         f"printf '{token}:%s:%s\\n' \"$(whence -p claude)\" \"$(whence -p codex)\"", "--enter")
    seen = None
    for _ in range(20):
        time.sleep(0.5)
        _rc, data, _err = orca(root, "terminal", "read", "--terminal", coord)
        lines = (data.get("result") or {}).get("terminal", {}).get("tail", [])
        seen = next((ln for ln in lines if ln.startswith(token + ":")), None)
        if seen:
            break
    want = f"{token}:{agents['claude']}:{agents['codex']}"
    if seen != want:
        raise IsolationError(f"the coordinator shell resolves the agents to {seen!r}, not the fakes")
    out = {"runtime_pid": pid, "binding": binding, "agent_override": override, "shell": seen, "agents": agents}
    if launch:
        out["launch"] = _launch_probe(root)
    return out


# -- teardown ---------------------------------------------------------------------------------------

def down(root: Path, *, obs: Observer | None = None, settle: float = 120) -> dict:
    """Stop DIR's workers and terminals through Orca (identity checked first), delete the fakes' leases, ask the
    keeper to stop serve, wait for everything to leave by itself, then delete DIR. A leftover process, or a
    process table that cannot be read completely, keeps DIR and raises; nothing is signalled."""
    root = _root(root)  # refuses everything below without a valid ownership record
    obs = obs or observer(root)
    if serve_running(root):
        check_identity(root)  # before any change: refuse if the runtime is not the one bound at launch
        m = meta(root)
        if m.get("run"):
            rc, data, err = orca(root, "orchestration", "worker-list", "--run", m["run"], "--terminal-state",
                                 "active")
            for w in (data.get("result") or {}).get("workers", []) if rc == 0 else []:
                orca(root, "orchestration", "worker-stop", "--dispatch", w["dispatchId"])
        rc, data, _err = orca(root, "terminal", "list")
        for t in (data.get("result") or {}).get("terminals", []) if rc == 0 else []:
            if t.get("handle"):
                orca(root, "terminal", "close", "--terminal", t["handle"])
    leases = _delete_leases(root)
    stopped = stop_serve(root)
    try:
        left = wait_quiet(root, settle, obs)
    except ScanError as e:
        raise IsolationError(f"kept {root}: the process table could not be read completely ({e})") from e
    if left:
        raise IsolationError(f"kept {root}: leftover processes still refer to it, none signalled: "
                             f"{describe(left)}")
    root = _root(root)  # re-check right before deleting
    for dirpath, _dirs, _files in os.walk(root):
        os.chmod(dirpath, 0o700)
    shutil.rmtree(root)
    return {"removed": str(root), "leases_deleted": leases, "serve": stopped, "remaining_processes": []}


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "up":
        print(up())
    elif cmd == "verify":
        print(json.dumps(verify(Path(sys.argv[2])), default=str))
    elif cmd == "down":
        print(json.dumps(down(Path(sys.argv[2])), default=str))
    elif cmd == "keep":
        sys.exit(keeper_main(Path(sys.argv[2])))
    else:
        print(__doc__)
        sys.exit(2)
