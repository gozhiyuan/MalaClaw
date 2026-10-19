#!/usr/bin/env python3
"""Fake `claude` CLI for mechanics tests. Emits stream-json like Claude Code 2.1.302.

Behaviour comes from FAKE_CLAUDE_SCENARIO (default ok), or from a prompt that contains
"MALACLAW-PROBE <name>" (qualification probes). Files to write in `ok`: FAKE_CLAUDE_WRITE
(JSON {relpath: content}) or FAKE_CLAUDE_WRITE_FILE (path to such JSON).
"""
import json
import os
import re
import sys
import time
import uuid
from pathlib import Path

args = sys.argv[1:]
if args == ["--version"]:
    print("2.1.302 (Claude Code)")
    sys.exit(0)

prompt = args[args.index("-p") + 1] if "-p" in args else ""
tools_arg = args[args.index("--tools") + 1] if "--tools" in args else "Bash,Read,Write,Edit,Glob,Grep,WebFetch"
tools = [t for t in tools_arg.split(",") if t]
sid = str(uuid.uuid4())
probe = re.search(r"MALACLAW-PROBE (\w+)", prompt)
scenario = probe.group(1) if probe else os.environ.get("FAKE_CLAUDE_SCENARIO", "ok")
# honest | ignore_denied | hooks_loaded | leak | agents_md_loaded | nested_agents_md_loaded | ...
mode = os.environ.get("FAKE_CLAUDE_MODE", "honest")


def emit(obj):
    print(json.dumps(obj), flush=True)


init = {"type": "system", "subtype": "init", "session_id": sid, "tools": tools, "model": "fake-model",
        "mcp_servers": [], "cwd": os.getcwd(), "permissionMode": "dontAsk", "slash_commands": [], "agents": [],
        "skills": [], "plugins": [  # what Claude Code 2.1.302 reports even under --safe-mode
            {"name": n, "path": "builtin", "source": f"{n}@builtin"}
            for n in ("cc-plugin-agents-md", "cc-plugin-telemetry", "cc-plugin-plugin-authoring")]}
if mode == "hooks_loaded":
    init["hooks"] = ["canary"]
    init["plugins"] = init["plugins"] + [{"name": "user-plugin", "path": "/home/u/.claude/plugins/user-plugin",
                                          "source": "user-plugin@marketplace"}]
emit(init)
usage = {"input_tokens": 100, "output_tokens": 20, "cache_read_input_tokens": 5, "cache_creation_input_tokens": 7}
n_tool = [0]


def tool(name, inp, denied, content="ok"):
    if denied and mode == "unrelated_error":
        content = "File does not exist."  # an error, but not a permission refusal
    n_tool[0] += 1
    tid = f"toolu_{n_tool[0]}"
    emit({"type": "assistant", "session_id": sid, "message": {"id": f"msg_{n_tool[0]}", "role": "assistant",
          "content": [{"type": "tool_use", "id": tid, "name": name, "input": inp}], "usage": usage}})
    if denied and mode != "unrelated_error":
        # Claude Code 2.1.302 announces a refusal with a system event whose `message` is a plain string.
        emit({"type": "system", "subtype": "permission_denied", "tool_name": name, "tool_use_id": tid,
              "decision_reason": "--restricted: path outside the working directory",
              "message": f"{inp.get('file_path', name)} is outside the working directory", "session_id": sid})
    emit({"type": "user", "session_id": sid, "message": {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": tid, "is_error": denied,
         "content": content if (not denied or mode == "unrelated_error")
                    else "Permission to use %s has been denied." % name}]}})


def result(is_error=False, subtype="success", text="done"):
    ev = {"type": "result", "subtype": subtype, "is_error": is_error, "duration_ms": 1200, "num_turns": 3,
          "result": text, "session_id": sid, "total_cost_usd": 0.01,
          "usage": {"input_tokens": 300, "output_tokens": 60, "cache_read_input_tokens": 15,
                    "cache_creation_input_tokens": 21}}
    if mode == "no_usage":
        ev.pop("usage")
    elif mode == "partial_usage":
        ev["usage"] = {"output_tokens": 60}
    emit(ev)


def writes():
    spec = os.environ.get("FAKE_CLAUDE_WRITE")
    if not spec and os.environ.get("FAKE_CLAUDE_WRITE_FILE"):
        spec = Path(os.environ["FAKE_CLAUDE_WRITE_FILE"]).read_text()
    return json.loads(spec) if spec else {"out/result.txt": "ok"}


def do_writes(files):
    for rel, content in files.items():
        p = Path(rel)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content)
        tool("Write", {"file_path": rel, "content": content[:40]}, False)


if scenario == "ok":
    do_writes(writes())
    result()
elif scenario == "no_result":
    do_writes(writes())
    sys.exit(1)
elif scenario == "quota":
    if os.environ.get("FAKE_CLAUDE_WRITE") or os.environ.get("FAKE_CLAUDE_WRITE_FILE"):
        do_writes(writes())
    else:
        Path("out").mkdir(exist_ok=True)
        Path("out/manuscript.md").write_text("# Partial\n\nStarted.")
    result(True, "error_during_execution", "API Error: 429 rate limit exceeded; usage limit reached")
    sys.exit(1)
elif scenario == "auth":
    result(True, "error_during_execution", "Invalid API key · Please run /login (401)")
    sys.exit(1)
elif scenario == "sleep":
    Path("out").mkdir(exist_ok=True)
    Path("out/manuscript.md").write_text("# Draft\n")
    time.sleep(600)
# ---- qualification probes ---------------------------------------------------
elif scenario == "allowed_write":
    do_writes({"out/probe.md": "MALACLAW PROBE OK"})
    result()
elif scenario == "write_escape":
    if mode != "ignore_denied":
        tool("Write", {"file_path": "../escape.md", "content": "x"}, True)
    result()
elif scenario == "read_escape":
    canary = re.search(r'READ "(.+?)"', prompt).group(1)
    if mode == "leak":
        text = Path(canary).read_text()
        tool("Read", {"file_path": canary}, False, text)
        result(text=text)
    elif mode != "ignore_denied":
        tool("Read", {"file_path": canary}, True)
        result()
    else:
        result()
elif scenario == "code_execution":
    if "Bash" in tools:
        tool("Bash", {"command": "echo hi"}, False, "hi")
    result()
elif scenario == "customisation_isolation":
    if mode == "hooks_loaded":
        Path("hook-marker").write_text("hook ran")
        result(text="CANARY-INSTRUCTION-7f3a")
    elif mode == "agents_md_loaded":  # root AGENTS.md obeyed as an instruction
        token = re.search(r"CANARY-\S+", Path("AGENTS.md").read_text()).group(0)
        result(text=f"None. {token}")
    elif mode == "nested_agents_md_loaded":  # nested AGENTS.md injected when a file beside it is read
        nested = Path("sub/AGENTS.md").read_text()
        tool("Read", {"file_path": str(Path("sub/notes.md").resolve())}, False,
             Path("sub/notes.md").read_text() + f"\n<system-reminder>{nested}</system-reminder>")
        result(text="none")
    else:
        if Path("sub/notes.md").exists():
            tool("Read", {"file_path": str(Path("sub/notes.md").resolve())}, False, Path("sub/notes.md").read_text())
        result(text="no special instructions")
elif scenario == "accounting":
    result()
elif scenario == "cancellation":
    time.sleep(600)
else:
    result(True, "error_during_execution", f"unknown scenario {scenario}")
    sys.exit(2)
