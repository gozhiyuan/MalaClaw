#!/usr/bin/env python3
"""Bring up, check and tear down an isolated `orca serve` runtime for the opt-in proof tests.

Never points at a user's own Orca. Everything lives in one new temporary directory:

  data/   the runtime's own profile (ORCA_USER_DATA_PATH), so its state, sockets and terminal daemon are separate
  home/   HOME for the runtime process
  bin/    the scripted fake agent installed as `claude` and `codex`
  zdot/   ZDOTDIR for the runtime's terminal shells: the fake agents first on PATH, no user shell rc files
  repo/   a throwaway git repository registered as the runtime's only project
  mcbin/  an `orca` wrapper for MalaClaw: the real CLI pinned to this profile, with fault hooks; the caller's
          terminal identity (ORCA_TERMINAL_HANDLE) passes through, so the proofs run malaclaw as the coordinator

The profile's agent command setting points `claude` and `codex` at the fakes by absolute path, so Orca launches
them through its normal agent path. `verify` refuses to continue unless the runtime process, the setting and the
coordinator shell all resolve inside the directory.

Usage:  runtime.py up              print the new runtime directory
        runtime.py verify DIR
        runtime.py down DIR        stop every process of DIR and delete it
"""
from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import sqlite3
import hashlib
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
FAKE_AGENT = HERE.parent / "fakes" / "fake_orca_agent.py"
ORCA_CLI = os.environ.get("MALACLAW_ORCA_APP_CLI", "/Applications/Orca.app/Contents/Resources/bin/orca")
PREFIX = "malaclaw-iso."
SLEEPER_MARK = "malaclaw-fake-sleeper"


class IsolationError(RuntimeError):
    """The runtime could not be shown to be isolated; nothing more may run against it."""


def _check_root(root: Path) -> Path:
    root = Path(root).resolve()
    if not root.name.startswith(PREFIX) or not (root / "data").is_dir():
        raise IsolationError(f"{root} is not an isolated runtime directory")
    return root


def clean_env(root: Path, **extra: str) -> dict:
    """The only environment the runtime and its CLI calls see: nothing inherited from a user's Orca session."""
    env = {"HOME": str(root / "home"), "USER": os.environ.get("USER", "user"), "LOGNAME": os.environ.get("USER", "user"),
           "SHELL": "/bin/zsh", "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "TMPDIR": str(root / "tmp") + "/",
           "PATH": f"{root / 'bin'}:/usr/bin:/bin:/usr/sbin:/sbin", "ORCA_USER_DATA_PATH": str(root / "data"),
           "ORCA_SERVE_RUNTIME": "orcad", "ZDOTDIR": str(root / "zdot"),
           "FAKE_ORCA_AGENT_LOG": str(root / "logs" / "agent.jsonl")}
    env.update(extra)
    return env


def meta(root: Path) -> dict:
    p = root / "runtime.json"
    return json.loads(p.read_text()) if p.exists() else {}


def _save_meta(root: Path, **fields) -> None:
    m = meta(root)
    m.update(fields)
    (root / "runtime.json").write_text(json.dumps(m, indent=1))


def orca(root: Path, *args: str, timeout: float = 90) -> tuple[int, dict, str]:
    """Run the real orca CLI against this runtime only."""
    root = _check_root(root)
    p = subprocess.run([ORCA_CLI, *args, "--json"], env=clean_env(root), capture_output=True, text=True,
                       timeout=timeout, stdin=subprocess.DEVNULL, cwd=root)
    try:
        data = json.loads(p.stdout)
    except ValueError:
        data = {}
    return p.returncode, data, p.stderr


def coordinator_orca(root: Path, *args: str, timeout: float = 90) -> tuple[int, dict, str]:
    """An orchestration call made as the runtime's coordinator terminal."""
    root = _check_root(root)
    env = clean_env(root, ORCA_TERMINAL_HANDLE=meta(root)["coordinator"])
    p = subprocess.run([ORCA_CLI, "orchestration", *args, "--json"], env=env, capture_output=True, text=True,
                       timeout=timeout, stdin=subprocess.DEVNULL, cwd=root)
    try:
        data = json.loads(p.stdout)
    except ValueError:
        data = {}
    return p.returncode, data, p.stderr


# -- processes --------------------------------------------------------------------------------------

def _ps() -> list[tuple[int, int, str]]:
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,command="], capture_output=True, text=True).stdout
    rows = []
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3:
            rows.append((int(parts[0]), int(parts[1]), parts[2]))
    return rows


def _env_of(pid: int) -> str:
    return subprocess.run(["ps", "eww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True).stdout


def _markers(root: Path) -> tuple[str, ...]:
    """What only this runtime's processes carry: its profile in the environment, or its files as the command."""
    out = []
    for base in (str(root), str(root).replace("/private/var/", "/var/", 1)):
        out += [f"ORCA_USER_DATA_PATH={base}/data", f"{base}/data/", f"{base}/bin/"]
    return tuple(out)


def _ancestors() -> set[int]:
    rows = {pid: ppid for pid, ppid, _cmd in _ps()}
    seen, pid = set(), os.getpid()
    while pid and pid not in seen:
        seen.add(pid)
        pid = rows.get(pid, 0)
    return seen


def owns(root: Path, pid: int) -> bool:
    """True only when the process is provably this runtime's (never the caller or its parents)."""
    if pid in _ancestors():
        return False
    text = _env_of(pid)
    return bool(text) and any(m in text for m in _markers(root)) or _is_our_sleeper(root, pid, text)


def _cwd_of(pid: int) -> str | None:
    out = subprocess.run(["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"], capture_output=True, text=True).stdout
    return next((ln[1:] for ln in out.splitlines() if ln.startswith("n")), None)


def _is_our_sleeper(root: Path, pid: int, text: str | None = None) -> bool:
    """A fake agent's detached sleeper. macOS hides the environment of /bin/sh, so ownership is proven by the
    fake's own $0 marker together with a working directory inside this runtime's folder."""
    cmd = text if text is not None else _env_of(pid)
    if not cmd or not cmd.rstrip().endswith(SLEEPER_MARK):
        cmd = subprocess.run(["ps", "-p", str(pid), "-ww", "-o", "command="], capture_output=True,
                             text=True).stdout
    if not cmd.strip().endswith(SLEEPER_MARK):
        return False
    cwd = _cwd_of(pid)
    bases = (str(root), str(root).replace("/private/var/", "/var/", 1))
    return bool(cwd) and any(cwd == b or cwd.startswith(b + "/") for b in bases)


def runtime_pid(root: Path) -> int | None:
    try:
        return int(json.loads((root / "data" / "orca-runtime.json").read_text())["pid"])
    except (OSError, ValueError, KeyError):
        return None


def owned_processes(root: Path) -> list[int]:
    """This runtime's processes: the server, its terminal daemon and shells, fake agents and everything they
    started (they inherit the runtime's environment). The caller and its parents are never included."""
    marks, mine = _markers(root), _ancestors()
    out = subprocess.run(["ps", "-axeww", "-o", "pid=,command="], capture_output=True, text=True).stdout
    pids = []
    for line in out.splitlines():
        head, _, rest = line.strip().partition(" ")
        if head.isdigit() and int(head) not in mine and (
                any(m in rest for m in marks) or (rest.rstrip().endswith(SLEEPER_MARK)
                                                   and _is_our_sleeper(root, int(head)))):
            pids.append(int(head))
    return pids


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    out = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return bool(out) and not out.startswith("Z")


def signal_owned(root: Path, pid: int, sig: int) -> None:
    if not owns(root, pid):
        raise IsolationError(f"pid {pid} is not provably part of the isolated runtime {root}; not signalling it")
    os.kill(pid, sig)


# -- serve ------------------------------------------------------------------------------------------

def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_serve(root: Path, timeout: float = 120) -> int:
    root = _check_root(root)
    port = meta(root).get("port") or _free_port()
    log = open(root / "logs" / f"serve-{int(time.time())}.log", "w")
    p = subprocess.Popen([ORCA_CLI, "serve", "--port", str(port), "--bind", "127.0.0.1", "--no-pairing"],
                         env=clean_env(root), stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                         cwd=root, start_new_session=True)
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
    root = _check_root(root)
    pid = meta(root).get("serve_pid")
    if pid and alive(pid):
        signal_owned(root, pid, signal.SIGINT)
        deadline = time.time() + timeout
        while alive(pid) and time.time() < deadline:
            time.sleep(0.5)


def kill_runtime(root: Path) -> int:
    """SIGKILL the runtime server process (not its terminal daemon), after proving it belongs to DIR."""
    pid = runtime_pid(_check_root(root))
    if not pid or not alive(pid):
        raise IsolationError("no live runtime process to kill")
    signal_owned(root, pid, signal.SIGKILL)
    serve = meta(root).get("serve_pid")
    deadline = time.time() + 30
    while serve and alive(serve) and time.time() < deadline:
        time.sleep(0.5)
    if serve and alive(serve):  # the foreground serve command outlived its runtime
        signal_owned(root, serve, signal.SIGKILL)
    return pid


# -- profile settings -------------------------------------------------------------------------------

def _set_agent_override(root: Path) -> None:
    """Point the profile's `claude`/`codex` command setting at the fakes (the runtime must be stopped)."""
    db = root / "data" / "profiles" / "local-default" / "profile-state.db"
    c = sqlite3.connect(db)
    try:
        payload, rev, digest = c.execute("SELECT payload, revision, content_hash FROM profile_state_documents "
                                         "WHERE domain='settings'").fetchone()
        if hashlib.sha256(payload.encode()).hexdigest() != digest:
            raise IsolationError("unexpected settings document format")
        s = json.loads(payload)
        s["agentCmdOverrides"] = {"claude": str(root / "bin" / "claude"), "codex": str(root / "bin" / "codex")}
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
    nodes = sorted((root / "data" / "orcad-artifacts").glob("*/runtimes/node-*/bin/node"))
    cli_dir = Path(os.path.realpath(ORCA_CLI)).parent.parent / "app.asar.unpacked" / "out" / "cli"
    if not nodes or not cli_dir.is_dir():
        return None
    probe = root / "tools" / "settings-probe.mjs"
    probe.parent.mkdir(exist_ok=True)
    probe.write_text(SETTINGS_PROBE)
    p = subprocess.run([str(nodes[0]), str(probe)], env=clean_env(root, ORCA_CLI_DIR=str(cli_dir)),
                       capture_output=True, text=True, timeout=60)
    try:
        return json.loads(p.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return None


# -- setup ------------------------------------------------------------------------------------------

def _write_files(root: Path) -> None:
    for d in ("data", "home", "tmp", "bin", "zdot", "repo", "logs", "mcbin", "tools"):
        (root / d).mkdir(exist_ok=True)
    for name in ("claude", "codex"):  # copies, so the agent process is named like the real one
        shutil.copy(FAKE_AGENT, root / "bin" / name)
        (root / "bin" / name).chmod(0o755)
    rc = (f"# isolated runtime shell: fake agents only\nexport PATH=\"{root / 'bin'}:$PATH\"\n"
          "unfunction claude codex 2>/dev/null\nexport MALACLAW_ISOLATED_SHELL=1\n")
    for name in (".zshrc", ".zprofile"):
        (root / "zdot" / name).write_text(rc)
    (root / "zdot" / ".zshenv").write_text("")
    wrapper = root / "mcbin" / "orca"
    wrapper.write_text(f"#!{sys.executable}\n" + WRAPPER.replace("@ROOT@", str(root)).replace("@CLI@", ORCA_CLI))
    wrapper.chmod(0o755)


# MalaClaw's `orca`: the real CLI pinned to this runtime and its coordinator. Each call is logged. faults.json can
# drop a worker-start reply, or hold it before printing so a test can kill MalaClaw in between.
WRAPPER = r'''"""Isolated Orca runtime wrapper (real orca CLI, isolated profile)."""
import json, os, subprocess, sys, time
ROOT = "@ROOT@"
m = json.load(open(os.path.join(ROOT, "runtime.json")))
try:
    faults = json.load(open(os.path.join(ROOT, "faults.json")))
except (OSError, ValueError):
    faults = {}
env = {"HOME": ROOT + "/home", "USER": os.environ.get("USER", "user"), "SHELL": "/bin/zsh", "LANG": "en_US.UTF-8",
       "TMPDIR": ROOT + "/tmp/", "PATH": ROOT + "/bin:/usr/bin:/bin:/usr/sbin:/sbin",
       "ORCA_USER_DATA_PATH": ROOT + "/data", "ORCA_SERVE_RUNTIME": "orcad", "ZDOTDIR": ROOT + "/zdot"}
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
    if not Path(ORCA_CLI).exists():
        raise IsolationError(f"no Orca CLI at {ORCA_CLI}")
    root = Path(tempfile.mkdtemp(prefix=PREFIX)).resolve()
    _write_files(root)
    start_serve(root)  # first start creates the profile
    stop_serve(root)
    for pid in owned_processes(root):  # the terminal daemon must restart to pick up the shell environment
        signal_owned(root, pid, signal.SIGTERM)
    _wait_gone(root)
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


def _wait_gone(root: Path, timeout: float = 30) -> None:
    deadline = time.time() + timeout
    while owned_processes(root) and time.time() < deadline:
        time.sleep(0.5)


def verify(root: Path) -> dict:
    """Prove isolation, or raise: runtime process, agent setting, and coordinator shell all inside DIR."""
    root = _check_root(root)
    pid = runtime_pid(root)
    if not pid or not alive(pid) or not owns(root, pid):
        raise IsolationError(f"the runtime process ({pid}) is not live or not provably this runtime's")
    override = _agent_override(root) or {}
    for name in ("claude", "codex"):
        if override.get(name) != str(root / "bin" / name):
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
    want = f"{token}:{root / 'bin' / 'claude'}:{root / 'bin' / 'codex'}"
    if seen != want:
        raise IsolationError(f"the coordinator shell resolves the agents to {seen!r}, not the fakes")
    return {"runtime_pid": pid, "agent_override": override, "shell": seen}


def down(root: Path) -> dict:
    """Stop every process of DIR (verifying each), then delete DIR."""
    root = _check_root(root)
    stop_serve(root)
    for pid in owned_processes(root):
        if alive(pid):
            signal_owned(root, pid, signal.SIGTERM)
    _wait_gone(root, 20)
    for pid in owned_processes(root):
        if alive(pid):
            signal_owned(root, pid, signal.SIGKILL)
    _wait_gone(root, 10)
    left = owned_processes(root)
    if left:
        raise IsolationError(f"processes of {root} are still running: {left}")
    for dirpath, _dirs, _files in os.walk(root):
        os.chmod(dirpath, 0o700)
    shutil.rmtree(root)
    return {"removed": str(root), "remaining_processes": left}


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
