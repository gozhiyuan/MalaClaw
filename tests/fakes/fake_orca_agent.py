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
  spawn      list of "child" | "bg" | "nohup" | "setsid": long sleepers started before finishing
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
  stop_file  absolute path: the sleepers of this scenario exit once it exists
  probe      a nonce: logged with this process's own path and content hash (the harness's launch check)

Every path the brief names (the stage, and pidfile, heartbeat, listing, counter, stop_file) must lie inside
FAKE_ORCA_AGENT_ROOT, a directory the test owns; `files` and `delete` entries must be relative paths inside the
stage's out/. Absolute paths there, `..`, and symlinks anywhere along a path are refused, and nothing is written
when FAKE_ORCA_AGENT_ROOT is unset. Sleepers carry `malaclaw-fake-sleeper:<MALACLAW_ISO_TOKEN>` as their last
argument and exit by themselves once FAKE_ORCA_AGENT_STOP or their stop_file exists (or after 30 minutes).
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
    exe = os.environ.get("ORCA_CLI_COMMAND") or "orca"
    p = subprocess.run([exe, "orchestration", *args, "--json"], capture_output=True, text=True)
    log(orca=args[:3], rc=p.returncode, out=p.stdout[-400:])
    return p.returncode


class Escape(ValueError):
    """A path from the brief points outside the directory the test owns."""


def allowed_root() -> Path:
    root = os.environ.get("FAKE_ORCA_AGENT_ROOT")
    if not root or not os.path.isabs(root):
        raise Escape("FAKE_ORCA_AGENT_ROOT is not set to an absolute directory")
    return Path(os.path.realpath(root))


def confine(path: str, base: Path | None = None) -> Path:
    """`path` (absolute, or relative to `base`) as a path inside the allowed root with no symlink on the way."""
    root = allowed_root()
    if base is None:
        if not os.path.isabs(path):
            raise Escape(f"{path!r} is not absolute")
        p = Path(os.path.normpath(path))
    else:
        if os.path.isabs(path) or ".." in Path(path).parts or not path:
            raise Escape(f"{path!r} must be a relative path inside the stage")
        p = Path(os.path.normpath(base / path))
    p = Path(str(p).replace("/var/", "/private/var/", 1)) if str(p).startswith("/var/") else p
    if p != root and root not in p.parents:
        raise Escape(f"{path!r} is outside {root}")
    cur = root
    for part in p.relative_to(root).parts:  # every existing component, the last one included, must be real
        cur = cur / part
        if os.path.islink(cur):
            raise Escape(f"{cur} is a symlink")
    return p


def write_inside(p: Path, body: str) -> None:
    root = allowed_root()
    cur = root
    for part in p.parent.relative_to(root).parts:
        cur = cur / part
        if os.path.islink(cur):
            raise Escape(f"{cur} is a symlink")
        if not cur.exists():
            cur.mkdir()
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "w") as f:
        f.write(body)


SLEEP_LOOP = ('n=0; while [ "$n" -lt 1800 ] && [ ! -e "$FAKE_STOP_ALL" ] && [ ! -e "$FAKE_STOP_TEST" ]; '
              'do sleep 1; n=$((n+1)); done')


def spawn(kind: str, ignore: bool, stop_file: str) -> int:
    loop = ("trap '' TERM HUP INT; " if ignore else "") + SLEEP_LOOP
    mark = f"malaclaw-fake-sleeper:{os.environ.get('MALACLAW_ISO_TOKEN', 'none')}"  # last argv word of each sleeper
    env = {**os.environ, "FAKE_STOP_ALL": os.environ.get("FAKE_ORCA_AGENT_STOP") or "/nonexistent/stop",
           "FAKE_STOP_TEST": stop_file or "/nonexistent/stop", "FAKE_LOOP": loop, "FAKE_MARK": mark}
    if kind == "child":
        return subprocess.Popen(["/bin/sh", "-c", loop, mark], env=env).pid
    inner = {"bg": '/bin/sh -c "$FAKE_LOOP" "$FAKE_MARK" >/dev/null 2>&1 & echo $!',
             "nohup": 'nohup /bin/sh -c "$FAKE_LOOP" "$FAKE_MARK" >/dev/null 2>&1 & echo $!',
             "setsid": "/usr/bin/python3 -c 'import os,sys; os.setsid(); "
                       "os.execv(\"/bin/sh\", [\"sh\", \"-c\", sys.argv[1], sys.argv[2]])' "
                       '"$FAKE_LOOP" "$FAKE_MARK" >/dev/null 2>&1 & echo $!'}[kind]
    # A shell starts the grandchild in the background and exits, so the grandchild's parent is gone.
    out = subprocess.run(["/bin/sh", "-c", inner], capture_output=True, text=True, env=env).stdout.split()
    return int(out[-1]) if out else -1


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
        counter = confine(scenario["counter"])
        n = int(counter.read_text()) if counter.exists() else 0
        write_inside(counter, str(n + 1))
        scenario = {**scenario, **scenario["turns"][min(n, len(scenario["turns"]) - 1)]}
    log(turn=True, ids=ids.groups() if ids else None, stage=stage.group(1) if stage else None, scenario=scenario)
    paths = {k: confine(scenario[k]) for k in ("pidfile", "heartbeat", "listing", "stop_file") if scenario.get(k)}
    ignore = bool(scenario.get("ignore_signals"))
    if ignore:
        for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(s, signal.SIG_IGN)
    if stage:
        out = confine(stage.group(1)) / "out"
        confine(str(out))
        if "listing" in paths:
            write_inside(paths["listing"], json.dumps(sorted(
                str(p.relative_to(out)) for p in out.rglob("*") if p.is_file() and not p.is_symlink())))
        for rel in scenario.get("delete", []):
            p = confine(rel, out)
            if p.exists():
                p.unlink()
        for rel, body in scenario.get("files", {}).items():
            write_inside(confine(rel, out), body)
    elif scenario.get("files") or scenario.get("delete"):
        raise Escape("files or delete without a MALACLAW-STAGE line")
    pids = {"agent": os.getpid()}
    for kind in scenario.get("spawn", []):
        pids[kind] = spawn(kind, ignore, str(paths.get("stop_file", "")))
    if "pidfile" in paths:
        write_inside(paths["pidfile"], json.dumps(pids))
    if "heartbeat" in paths:
        def beat(path=paths["heartbeat"]):
            while True:
                with open(path, "a") as f:
                    f.write(f"{time.time()}\n")
                time.sleep(0.2)
        threading.Thread(target=beat, daemon=True).start()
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
    log(argv=sys.argv, cwd=os.getcwd())
    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd) if os.isatty(fd) else None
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
