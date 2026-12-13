#!/usr/bin/env python3
"""Bring up, check and tear down an isolated `orca serve` runtime for the opt-in proof tests.

Never points at a user's own Orca. Everything lives in one new temporary directory that the harness creates and
claims with an ownership record (`.malaclaw-iso-owner.json`: a random run token, who created it, its real path
and inode). Every command, signal and deletion first re-checks that record and the directory layout, and
refuses without it:

  data/   the runtime's own profile (ORCA_USER_DATA_PATH), so its state, sockets and terminal daemon are separate
  home/   HOME for the runtime process
  bin/    the scripted fake agent installed as `claude` and `codex` (regular files, hash-checked)
  zdot/   ZDOTDIR for the runtime's terminal shells: the fake agents first on PATH, no user shell rc files
  repo/   a throwaway git repository registered as the runtime's only project
  work/   the only place a fake agent may write; the proofs keep their MalaClaw homes and stages here
  mcbin/  an `orca` wrapper for MalaClaw: the real CLI pinned to this profile, with fault hooks; the caller's
          terminal identity (ORCA_TERMINAL_HANDLE) passes through, so the proofs run malaclaw as the coordinator

The runtime starts with a scrubbed environment: no credentials, nothing inherited from a user's Orca session, a
PATH on which only the fakes provide `claude` and `codex`, and the run token. The profile's agent command setting
points both agents at the fakes by absolute path. `verify` refuses to continue unless the runtime process, the
setting, the fake files, the coordinator shell and a real launch through `worker-start --agent` all resolve to
this directory. Signals follow `ownership.py`: exact per-run evidence, start time rechecked before each one.

Usage:  runtime.py up              print the new runtime directory
        runtime.py verify DIR
        runtime.py down DIR        stop every process of DIR (proven ones only) and delete it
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
from ownership import TOKEN_VAR, Owner, OwnershipError, has_mark  # noqa: E402

FAKE_AGENT = HERE.parent / "fakes" / "fake_orca_agent.py"
ORCA_CLI = os.environ.get("MALACLAW_ORCA_APP_CLI", "/Applications/Orca.app/Contents/Resources/bin/orca")
PREFIX = "malaclaw-iso."
OWNER_FILE = ".malaclaw-iso-owner.json"
CREATED_BY = "malaclaw isolated-orca harness"
LAYOUT = ("data", "home", "tmp", "bin", "zdot", "repo", "logs", "mcbin", "tools", "work")
AGENTS = ("claude", "codex")
SYSTEM_PATH = ("/usr/bin", "/bin", "/usr/sbin", "/sbin")
# Provider and forge credentials the runtime must never see (the environment is built from scratch anyway).
CREDENTIAL_PREFIXES = ("ANTHROPIC_", "OPENAI_", "CLAUDE_CODE_", "CODEX_", "AWS_", "GOOGLE_", "AZURE_",
                       "GITHUB_TOKEN", "GH_TOKEN", "OPENROUTER_")
STOP_ALL = "work/.stop-sleepers"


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
            or not isinstance(rec.get("token"), str) or len(rec["token"]) < 32):
        raise IsolationError(f"{real}'s ownership record does not match this directory")
    for name in LAYOUT:
        _real_dir(real / name)
        if os.path.realpath(real / name) != str(real / name):
            raise IsolationError(f"{real / name} resolves outside the runtime directory")
    return rec


def _root(root: Path) -> Path:
    record(root)
    return Path(os.path.realpath(root))


def owner(root: Path) -> Owner:
    rec = record(root)
    return Owner(Path(rec["realpath"]), rec["token"])


def clean_env(root: Path, **extra: str) -> dict:
    """The only environment the runtime and its CLI calls see: built from scratch, with the run token."""
    rec = record(root)
    root = Path(rec["realpath"])
    env = {"HOME": str(root / "home"), "USER": os.environ.get("USER", "user"), "LOGNAME": os.environ.get("USER", "user"),
           "SHELL": "/bin/zsh", "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "TMPDIR": str(root / "tmp") + "/",
           "PATH": ":".join([str(root / "bin"), *SYSTEM_PATH]), "ORCA_USER_DATA_PATH": str(root / "data"),
           "ORCA_SERVE_RUNTIME": "orcad", "ZDOTDIR": str(root / "zdot"),
           "FAKE_ORCA_AGENT_LOG": str(root / "logs" / "agent.jsonl"),
           "FAKE_ORCA_AGENT_ROOT": str(root / "work"), "FAKE_ORCA_AGENT_STOP": str(root / STOP_ALL),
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


def orca(root: Path, *args: str, timeout: float = 90) -> tuple[int, dict, str]:
    """Run the real orca CLI against this runtime only."""
    root = _root(root)
    p = subprocess.run([ORCA_CLI, *args, "--json"], env=clean_env(root), capture_output=True, text=True,
                       timeout=timeout, stdin=subprocess.DEVNULL, cwd=root)
    try:
        data = json.loads(p.stdout)
    except ValueError:
        data = {}
    return p.returncode, data, p.stderr


def coordinator_orca(root: Path, *args: str, timeout: float = 90) -> tuple[int, dict, str]:
    """An orchestration call made as the runtime's coordinator terminal."""
    root = _root(root)
    env = clean_env(root, ORCA_TERMINAL_HANDLE=meta(root)["coordinator"])
    p = subprocess.run([ORCA_CLI, "orchestration", *args, "--json"], env=env, capture_output=True, text=True,
                       timeout=timeout, stdin=subprocess.DEVNULL, cwd=root)
    try:
        data = json.loads(p.stdout)
    except ValueError:
        data = {}
    return p.returncode, data, p.stderr


# -- processes --------------------------------------------------------------------------------------

def alive(pid: int) -> bool:
    """Observation only (signal 0 delivers nothing)."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    out = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return bool(out) and not out.startswith("Z")


def runtime_pid(root: Path) -> int | None:
    try:
        return int(json.loads((_root(root) / "data" / "orca-runtime.json").read_text())["pid"])
    except (OSError, ValueError, KeyError):
        return None


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_serve(root: Path, timeout: float = 120) -> int:
    root = _root(root)
    port = meta(root).get("port") or _free_port()
    log = open(root / "logs" / f"serve-{int(time.time())}.log", "w")
    # A new session: serve leads a process group the harness created and can signal as a whole.
    p = subprocess.Popen([ORCA_CLI, "serve", "--port", str(port), "--bind", "127.0.0.1", "--no-pairing"],
                         env=clean_env(root), stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                         cwd=root, start_new_session=True)
    try:
        owner(root).record_launched(p.pid, role="group-leader")
    except OwnershipError as e:
        raise IsolationError(f"could not record the serve process just launched: {e}") from e
    deadline = time.time() + timeout
    while time.time() < deadline:
        if "Orca server ready" in Path(log.name).read_text(errors="replace"):
            _save_meta(root, port=port, serve_pid=p.pid, serve_log=log.name)
            return p.pid
        if p.poll() is not None:
            break
        time.sleep(0.5)
    raise IsolationError(f"orca serve did not become ready; see {log.name}")


def stop_serve(root: Path, timeout: float = 60) -> None:
    root = _root(root)
    pid = meta(root).get("serve_pid")
    if pid and alive(pid):
        owner(root).signal_group(pid, signal.SIGINT)
        deadline = time.time() + timeout
        while alive(pid) and time.time() < deadline:
            time.sleep(0.5)


def _runtime_in_group(root: Path) -> int:
    """The runtime server process, proven by the run token and membership in serve's process group."""
    root = _root(root)
    pid, serve = runtime_pid(root), meta(root).get("serve_pid")
    if not pid or not alive(pid):
        raise IsolationError("no live runtime process")
    try:
        info = owner(root).record(pid, role="runtime")
    except OwnershipError as e:
        raise IsolationError(f"the runtime process is not provably this directory's: {e}") from e
    if info.pgid != serve:
        raise IsolationError(f"runtime pid {pid} is not in the process group the harness created ({serve})")
    return pid


def kill_runtime(root: Path) -> int:
    """SIGKILL the runtime server process (not its terminal daemon), after proving it belongs to DIR."""
    root = _root(root)
    pid = _runtime_in_group(root)
    own = owner(root)
    own.signal(pid, signal.SIGKILL)
    serve = meta(root).get("serve_pid")
    deadline = time.time() + 30
    while serve and alive(serve) and time.time() < deadline:
        time.sleep(0.5)
    if serve and alive(serve):  # the foreground serve command outlived its runtime
        own.signal_group(serve, signal.SIGKILL)
    return pid


def _stop_proven(root: Path, timeout: float = 20) -> list[int]:
    """TERM then KILL every process with exact evidence of this run; return the ones still alive."""
    own = owner(root)
    for sig, wait in ((signal.SIGTERM, timeout), (signal.SIGKILL, 10)):
        for p in own.owned():
            try:
                own.record(p.pid)
                own.signal(p.pid, sig)
            except OwnershipError:
                pass  # vanished or changed between listing and recording: never signalled
        deadline = time.time() + wait
        while own.owned() and time.time() < deadline:
            time.sleep(0.5)
    return [p.pid for p in own.owned()]


# -- profile settings -------------------------------------------------------------------------------

def _set_agent_override(root: Path) -> None:
    """Point the profile's `claude`/`codex` command setting at the fakes (the runtime must be stopped)."""
    root = _root(root)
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


def _agent_override(root: Path) -> dict | None:
    root = _root(root)
    nodes = sorted((root / "data" / "orcad-artifacts").glob("*/runtimes/node-*/bin/node"))
    cli_dir = Path(os.path.realpath(ORCA_CLI)).parent.parent / "app.asar.unpacked" / "out" / "cli"
    if not nodes or not cli_dir.is_dir():
        return None
    probe = root / "tools" / "settings-probe.mjs"
    probe.write_text(SETTINGS_PROBE)
    p = subprocess.run([str(nodes[0]), str(probe)], env=clean_env(root, ORCA_CLI_DIR=str(cli_dir)),
                       capture_output=True, text=True, timeout=60)
    try:
        return json.loads(p.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return None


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
           "fake_sha256": _sha256(FAKE_AGENT)}
    for d in LAYOUT:
        (real / d).mkdir()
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
    wrapper.write_text(f"#!{sys.executable}\n" + WRAPPER.replace("@ROOT@", str(real)).replace("@CLI@", ORCA_CLI))
    wrapper.chmod(0o755)
    record(real)
    return rec


# MalaClaw's `orca`: the real CLI pinned to this runtime. Each call is logged. faults.json can drop a worker-start
# reply, or hold it before printing so a test can kill MalaClaw in between.
WRAPPER = r'''"""Isolated Orca runtime wrapper (real orca CLI, isolated profile)."""
import json, os, subprocess, sys, time
ROOT = "@ROOT@"
rec = json.load(open(os.path.join(ROOT, ".malaclaw-iso-owner.json")))
try:
    faults = json.load(open(os.path.join(ROOT, "faults.json")))
except (OSError, ValueError):
    faults = {}
env = {"HOME": ROOT + "/home", "USER": os.environ.get("USER", "user"), "SHELL": "/bin/zsh", "LANG": "en_US.UTF-8",
       "TMPDIR": ROOT + "/tmp/", "PATH": ROOT + "/bin:/usr/bin:/bin:/usr/sbin:/sbin",
       "ORCA_USER_DATA_PATH": ROOT + "/data", "ORCA_SERVE_RUNTIME": "orcad", "ZDOTDIR": ROOT + "/zdot",
       "MALACLAW_ISO_TOKEN": rec["token"]}
# The caller's terminal identity passes through unchanged, as it would for a command run in that terminal.
env.update({k: os.environ[k] for k in ("ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY") if k in os.environ})
args = sys.argv[1:]
t0 = time.time()
p = subprocess.run(["@CLI@", *args], env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL)
start = args[:2] == ["orchestration", "worker-start"] and "--retry-request" not in args
with open(os.path.join(ROOT, "logs", "mc-orca-calls.jsonl"), "a") as f:
    f.write(json.dumps({"t0": t0, "t1": time.time(), "args": args, "rc": p.returncode, "out": p.stdout[-2000:]}) + "\n")
if start and faults.get("hold_start_reply"):
    open(os.path.join(ROOT, "logs", "start-reply-held"), "w").write(str(os.getppid()))
    time.sleep(float(faults["hold_start_reply"]))
if start and faults.get("drop_start_reply"):
    sys.exit(0)
sys.stdout.write(p.stdout)
sys.stderr.write(p.stderr)
sys.exit(p.returncode)
'''


def up() -> Path:
    _refuse_in_ci()
    if not Path(ORCA_CLI).exists():
        raise IsolationError(f"no Orca CLI at {ORCA_CLI}")
    root = Path(os.path.realpath(tempfile.mkdtemp(prefix=PREFIX)))
    scaffold(root)
    check_agents(root)
    start_serve(root)  # first start creates the profile
    stop_serve(root)
    left = _stop_proven(root)  # the terminal daemon must restart to pick up the shell environment
    if left:
        raise IsolationError(f"runtime processes did not stop: {left}")
    _set_agent_override(root)
    start_serve(root)
    for args in (["init", "-q", "-b", "main"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid",
                                                "commit", "-q", "--allow-empty", "-m", "init"]):
        subprocess.run(["git", *args], cwd=root / "repo", check=True, env=clean_env(root))
    rc, data, err = orca(root, "repo", "add", "--path", str(root / "repo"))
    if rc != 0:
        raise IsolationError(f"repo add failed: {err or data}")
    rc, data, err = orca(root, "terminal", "create", "--worktree", f"path:{root / 'repo'}", "--title", "coordinator",
                         "--keep-open")
    if rc != 0:
        raise IsolationError(f"terminal create failed: {err or data}")
    _save_meta(root, dir=str(root), coordinator=data["result"]["terminal"]["handle"], worktree=str(root / "repo"))
    rc, data, err = coordinator_orca(root, "run-create", "--objective", "malaclaw isolated proofs")
    if rc != 0:
        raise IsolationError(f"run-create failed: {err or data}")
    _save_meta(root, run=data["result"]["runId"], orca_version=_version())
    verify(root)
    return root


def _version() -> str:
    return subprocess.run([ORCA_CLI, "--version"], capture_output=True, text=True).stdout.strip()


# -- verification -----------------------------------------------------------------------------------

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


def _runtime_env(pid: int) -> list[str]:
    out = subprocess.run(["ps", "-E", "-ww", "-o", "command=", "-p", str(pid)], capture_output=True,
                         text=True).stdout
    return out.split()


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
    """Prove isolation, or raise: ownership record, fake files and PATH, runtime process, agent setting,
    coordinator shell, and (with `launch`) a real launch of each agent through worker-start."""
    root = _root(root)
    agents = check_agents(root)
    pid = _runtime_in_group(root)
    env = _runtime_env(pid)
    if f"ORCA_USER_DATA_PATH={root / 'data'}" not in env:
        raise IsolationError(f"the runtime process ({pid}) does not use this directory's profile")
    leaked = [w.split("=", 1)[0] for w in env if "=" in w and w.startswith(CREDENTIAL_PREFIXES)]
    if leaked:
        raise IsolationError(f"the runtime process carries credential variables: {leaked}")
    _rc, status, _err = orca(root, "status")
    rid = json.loads((root / "data" / "orca-runtime.json").read_text()).get("runtimeId")
    if not rid or (status.get("_meta") or {}).get("runtimeId") != rid:
        raise IsolationError("the orca CLI does not reach this directory's runtime")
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
    out = {"runtime_pid": pid, "agent_override": override, "shell": seen, "agents": agents}
    if launch:
        out["launch"] = _launch_probe(root)
    return out


# -- teardown ---------------------------------------------------------------------------------------

def down(root: Path) -> dict:
    """Stop DIR's workers through Orca, let the fake sleepers exit on their stop file, stop the processes proven
    to be this run's, then delete DIR. Anything else that still refers to DIR is reported and DIR is kept."""
    root = _root(root)  # refuses everything below without a valid ownership record
    m = meta(root)
    rt = runtime_pid(root)
    if m.get("run") and rt and alive(rt):
        rc, data, _err = orca(root, "orchestration", "worker-list", "--run", m["run"], "--terminal-state", "active")
        for w in (data.get("result") or {}).get("workers", []) if rc == 0 else []:
            orca(root, "orchestration", "worker-stop", "--dispatch", w["dispatchId"])
    (root / STOP_ALL).touch()
    own = owner(root)
    deadline = time.time() + 10
    while any(has_mark(p, own.token) for p in own.owned()) and time.time() < deadline:
        time.sleep(0.5)
    stop_serve(root)
    left = _stop_proven(root)
    others = [p.pid for p in own.mentions() if p.pid not in left]
    if left or others:
        raise IsolationError(f"kept {root}: processes still refer to it (proven: {left}; unproven, not "
                             f"signalled: {others})")
    root = _root(root)  # re-check right before deleting
    for dirpath, _dirs, _files in os.walk(root):
        os.chmod(dirpath, 0o700)
    shutil.rmtree(root)
    return {"removed": str(root), "remaining_processes": []}


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "up":
        print(up())
    elif cmd == "verify":
        print(json.dumps(verify(Path(sys.argv[2]))))
    elif cmd == "down":
        print(json.dumps(down(Path(sys.argv[2]))))
    else:
        print(__doc__)
        sys.exit(2)
