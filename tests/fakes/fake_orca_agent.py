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
Hook events are delivered by running the commands of the hook plugin Orca names in ORCA_CLAUDE_HOOK_PLUGIN_DIR,
as the real agent would.
"""
from __future__ import annotations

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


def spawn(kind: str, ignore: bool) -> int:
    trap = "trap '' TERM HUP INT; " if ignore else ""
    sleeper = f"{trap}while :; do sleep 1; done"
    mark = "malaclaw-fake-sleeper"  # $0 of every sleeper, so a harness can find leftovers
    if kind == "child":
        return subprocess.Popen(["/bin/sh", "-c", sleeper, mark]).pid
    inner = {"bg": f"/bin/sh -c \"{sleeper}\" {mark} >/dev/null 2>&1 & echo $!",
             "nohup": f"nohup /bin/sh -c \"{sleeper}\" {mark} >/dev/null 2>&1 & echo $!",
             "setsid": "/usr/bin/python3 -c 'import os,sys; os.setsid(); "
                       "os.execv(\"/bin/sh\", [\"sh\", \"-c\", sys.argv[1], sys.argv[2]])' "
                       f"\"{sleeper}\" {mark} >/dev/null 2>&1 & echo $!"}[kind]
    # A shell starts the grandchild in the background and exits, so the grandchild's parent is gone.
    out = subprocess.run(["/bin/sh", "-c", inner], capture_output=True, text=True).stdout.split()
    return int(out[-1]) if out else -1


def run_turn(text: str) -> bool:
    """Follow the brief; return False when the scenario ends the agent process."""
    hook("UserPromptSubmit", prompt=text[:2000])
    sys.stdout.write("\r\n✻ Working…\r\n")
    sys.stdout.flush()
    ids = re.search(r"--from (\S+) --type worker_done .*?--task-id (\S+) --dispatch-id (\S+)", text)
    stage = re.search(r"^MALACLAW-STAGE: (.+?)\s*$", text, re.M)
    m = re.search(r"^FAKE-AGENT: (\{.*\})\s*$", text, re.M)
    scenario = json.loads(m.group(1)) if m else {}
    if scenario.get("turns") and scenario.get("counter"):  # the Task's n-th dispatch follows turns[n]
        counter = Path(scenario["counter"])
        n = int(counter.read_text()) if counter.exists() else 0
        counter.write_text(str(n + 1))
        scenario = {**scenario, **scenario["turns"][min(n, len(scenario["turns"]) - 1)]}
    log(turn=True, ids=ids.groups() if ids else None, stage=stage.group(1) if stage else None, scenario=scenario)
    ignore = bool(scenario.get("ignore_signals"))
    if ignore:
        for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(s, signal.SIG_IGN)
    if stage:
        out = Path(stage.group(1)) / "out"
        if scenario.get("listing"):
            Path(scenario["listing"]).write_text(json.dumps(sorted(
                str(p.relative_to(out)) for p in out.rglob("*") if p.is_file())))
        for rel in scenario.get("delete", []):
            (out / rel).unlink(missing_ok=True)
        for rel, body in scenario.get("files", {}).items():
            p = Path(stage.group(1)) / "out" / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(body)
    pids = {"agent": os.getpid()}
    for kind in scenario.get("spawn", []):
        pids[kind] = spawn(kind, ignore)
    if scenario.get("pidfile"):
        Path(scenario["pidfile"]).write_text(json.dumps(pids))
    if scenario.get("heartbeat"):
        def beat(path=scenario["heartbeat"]):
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
