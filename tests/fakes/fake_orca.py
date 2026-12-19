#!/usr/bin/env python3
"""Fake `orca orchestration` CLI for offline tests. MALACLAW-FAKE-ORCA

State lives in the JSON file named by FAKE_ORCA_STATE; every call is appended to FAKE_ORCA_LOG (JSON lines).
`state["script"]` scripts behaviour:
  start: ok | drop (dispatch created, no output) | refuse | hang (dispatch created, then sleep)
         | error_after_dispatch (dispatch created, then an error reply)
  request_ids: include requestId in start replies
  page_size: worker-list page size;  list: ok | error | incomplete;  list_error_after: error from page N
  hide: dispatch ids hidden from worker-list; hide_from: hide dispatches from this index on;  active_extra: synthetic active workers from other runs
  Without --run, worker-list is scoped like Orca's: to the caller's Run when ORCA_TERMINAL_HANDLE or ORCA_PANE_KEY
  is set (scope.source "bound", rows of that Run only), otherwise to every Run ("all").
  refuse_code: the error code of a refused start (default agent_unconfigured);  scope: force scope.source
  tail: {dispatch_id: [lines]} served by worker-read as the terminal tail;  read: {dispatch_id: receipt path}
  stop: ok | unknown;  worker: {files, state, failure} applied to the stage at start
  show: {dispatch_id: receipt path} served verbatim by worker-show (recorded receipts)
  Request ids: worker-start --retry-request ID creates a dispatch under ID the first time and replays it after;
  expire_requests: a known ID is no longer found (request_not_found), and a new dispatch is NOT created.
  Each dispatch gets a terminal handle (term_<seq>), named in the start reply and in worker-show --full, and a
  synthetic agentPid that only the fake process table (fakes/fake_scan.py) uses; Orca itself reports no pid.
  terminal: ok | none (no receipt names one) | conflict (worker-show names another) | structured (receipts carry
    a list or an object where the handle belongs);  terminal_container: terminal | terminalResource
    (worker-show carries a list where that object belongs, the other fields stay valid);  no_pid: no agent process.
  full_request_id: false hides requestId from worker-show --full;  detail: {field: value} overrides fields of
  worker-show --full's dispatch;  scope_run: force scope.run;  drop_task_id: worker-list rows lack taskId.
  stop_reply: replaces the worker-stop reply (e.g. {} or another dispatch);  brief: ok | missing_marker | error
  for `brief --dispatch` (the Task's brief, which carries the MALACLAW-* lines).
The helper functions at the bottom let tests read and change the state.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
from pathlib import Path


def _load(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {"seq": 0, "tasks": {}, "dispatches": [], "requests": {}, "script": {}}


def _save(path: Path, state: dict) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1))
    os.replace(tmp, path)


def _opt(args, name, default=None):
    return args[args.index(name) + 1] if name in args else default


def _ok(result):
    print(json.dumps({"ok": True, "result": result}))
    return 0


def _err(code, message, rc=1):
    print(json.dumps({"ok": False, "error": {"code": code, "message": message}}))
    return rc


def _new_id(state, prefix):
    state["seq"] += 1
    return f"{prefix}_{state['seq']:06d}"


def _concise(d):
    return {k: d.get(k) for k in ("dispatchId", "taskId", "runId", "state", "liveness", "terminalState")}


def _terminal_of(d, script, where):
    mode = script.get("terminal", "ok")
    if mode == "none":
        return None
    if mode == "conflict" and where == "show":
        return d["terminal"] + "x"
    if mode == "structured":  # a malformed receipt: a structured value where a handle string belongs
        return [d["terminal"]] if where == "start" else {"handle": d["terminal"]}
    return d["terminal"]


def _malformed_container(script) -> str | None:
    """`terminal_container`: which worker-show container is replaced by a list (the others stay valid)."""
    return script.get("terminal_container")


def _run_worker(state, d, script):
    """Simulate the worker: write files into the stage named in the Task brief, then report."""
    brief = state["tasks"][d["taskId"]]["brief"]
    m = re.search(r"^MALACLAW-STAGE: (.+)$", brief, re.M)
    worker = script.get("worker", {})
    if m:
        for rel, text in worker.get("files", {}).items():
            p = Path(m.group(1)) / "out" / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text)
    d.update(state=worker.get("state", "ready"), lastFailure=worker.get("failure"))


def main(argv: list[str]) -> int:
    state_path = Path(os.environ["FAKE_ORCA_STATE"])
    with open(os.environ["FAKE_ORCA_LOG"], "a") as log:
        log.write(json.dumps(argv) + "\n")
    if argv[:1] != ["orchestration"] or len(argv) < 2:
        return _err("usage", "fake orca supports orchestration commands only", 2)
    cmd, args = argv[1], argv[2:]
    state = _load(state_path)
    script = state.get("script", {})
    if cmd == "task-create":
        tid = _new_id(state, "task")
        state["tasks"][tid] = {"run": _opt(args, "--run"), "title": _opt(args, "--task-title"),
                               "brief": Path(_opt(args, "--spec-file")).read_text()}
        _save(state_path, state)
        return _ok({"taskId": tid, "status": "ready"})
    if cmd == "worker-start":
        rid = _opt(args, "--retry-request")
        if rid and rid in state["requests"]:
            if script.get("expire_requests"):
                return _err("request_not_found", f"request {rid} was not found")
            d = next(x for x in state["dispatches"] if x["dispatchId"] == state["requests"][rid])
            return _ok({"dispatchId": d["dispatchId"], "taskId": d["taskId"], "requestId": rid, "replayed": True})
        if rid and script.get("expire_requests"):
            return _err("request_not_found", f"request {rid} was not found")
        mode = script.get("start", "ok")
        if mode == "refuse":  # a code Orca returns before any dispatch exists
            return _err(script.get("refuse_code", "agent_unconfigured"), "Nothing was started.")
        task = _opt(args, "--task")
        d = {"dispatchId": _new_id(state, "ctx"), "taskId": task, "runId": state["tasks"][task]["run"],
             "state": "ready", "liveness": "live", "terminalState": "active",
             "retryOfDispatchId": _opt(args, "--retry-of"), "agent": _opt(args, "--agent")}
        rid = rid or _new_id(state, "req")
        d["requestId"] = rid
        d["terminal"] = f"term_{state['seq']:06d}"
        d["createdAt"] = time.time()
        if not script.get("no_pid"):
            d["agentPid"] = 50000 + state["seq"]
        state["requests"][rid] = d["dispatchId"]
        state["dispatches"].append(d)
        _run_worker(state, d, script)
        _save(state_path, state)
        if mode == "drop":
            return 0
        if mode == "error_after_dispatch":  # e.g. the start-wait limit expired after the dispatch existed
            return _err("start_wait_timeout", "the worker did not become ready in time")
        if mode == "hang":
            time.sleep(600)
            return 0
        reply = {"dispatchId": d["dispatchId"], "taskId": task, "runId": d["runId"], "state": d["state"],
                 "agent": d["agent"], "mode": "terminal"}
        if _terminal_of(d, script, "start"):
            reply["terminal"] = _terminal_of(d, script, "start")
        if script.get("request_ids"):
            reply["requestId"] = rid
        return _ok(reply)
    if cmd == "worker-list":
        if script.get("list") == "error":
            return _err("runtime_unavailable", "inventory unavailable")
        hide_from = script.get("hide_from", 1 << 30)  # dispatches created at or after this index are not visible
        rows = [d for i, d in reversed(list(enumerate(state["dispatches"])))
                if d["dispatchId"] not in script.get("hide", []) and i < hide_from]
        source = "flag" if _opt(args, "--run") else \
            "bound" if os.environ.get("ORCA_TERMINAL_HANDLE") or os.environ.get("ORCA_PANE_KEY") else "all"
        if source == "flag":
            rows = [d for d in rows if d["runId"] == _opt(args, "--run")]
        elif source == "bound":
            rows = [d for d in rows if d["runId"] == script.get("bound_run")]
        if _opt(args, "--terminal-state"):
            rows = [d for d in rows if d["terminalState"] == _opt(args, "--terminal-state")]
            if source == "all":
                rows += [{"dispatchId": f"ctx_other{i}", "taskId": "task_other", "runId": "run_other",
                          "terminalState": "active"} for i in range(script.get("active_extra", 0))]
        size = int(script.get("page_size", 100))
        page = int(_opt(args, "--cursor", "page:0").split(":")[1])
        if page >= script.get("list_error_after", 1 << 30):
            return _err("cursor_expired", "the cursor expired")
        chunk = rows[page * size:(page + 1) * size]
        result = {"workers": [_concise(d) for d in chunk], "scope": {"source": script.get("scope", source)}}
        if source == "flag":
            result["scope"]["run"] = script.get("scope_run", _opt(args, "--run"))
        if script.get("drop_task_id"):
            for w in result["workers"]:
                w.pop("taskId")
        if script.get("list") == "incomplete" and page > 0:
            del result["workers"]
        if (page + 1) * size < len(rows):
            result["nextCursor"] = f"page:{page + 1}"
        return _ok(result)
    dispatch = _opt(args, "--dispatch")
    d = next((x for x in state["dispatches"] if x["dispatchId"] == dispatch), None)
    if d is None:
        return _err("dispatch_not_found", f"Worker Dispatch {dispatch} was not found.")
    if cmd == "worker-show":
        receipt = script.get("show", {}).get(dispatch)
        if receipt:
            print(Path(receipt).read_text())
            return 0
        if "--full" in args:
            dispatch_ = {"id": d["dispatchId"], "taskId": d["taskId"], "runId": d["runId"],
                         "retryOfDispatchId": d["retryOfDispatchId"], "lastFailure": d.get("lastFailure")}
            if script.get("full_request_id", True) and d.get("requestId"):
                dispatch_["requestId"] = d["requestId"]
            dispatch_.update(script.get("detail", {}))
            worker = {"dispatchId": d["dispatchId"], "state": d["state"]}
            full = {"dispatch": dispatch_, "worker": worker}
            term = _terminal_of(d, script, "show")
            if term:
                worker["agentTerminalHandle"] = term
                full["terminal"] = {"handle": term}
                full["terminalResource"] = {"terminalHandle": term}
            if _malformed_container(script):
                full[_malformed_container(script)] = [term]
            return _ok(full)
        return _ok({**_concise(d), "lastFailure": d.get("lastFailure")})
    if cmd == "brief":
        mode = script.get("brief", "ok")
        if mode == "error":
            return _err("runtime_unavailable", "brief unavailable")
        text = state["tasks"][d["taskId"]]["brief"]
        if mode == "missing_marker":
            text = re.sub(r"^MALACLAW-ATTEMPT: .*$", "", text, flags=re.M)
        return _ok({"dispatchId": dispatch, "brief": {"preamble": "Orca worker preamble.", "task": text}})
    if cmd == "worker-read":
        receipt = script.get("read", {}).get(dispatch)
        if receipt:
            print(Path(receipt).read_text())
            return 0
        return _ok({"dispatchId": dispatch, "source": "terminal",
                    "terminal": {"tail": script.get("tail", {}).get(dispatch, []), "truncated": False}})
    if cmd == "worker-stop":
        if script.get("stop") == "unknown":
            return _err("stop_unknown", "the agent exit was not proven")
        if "stop_reply" in script:
            return _ok(script["stop_reply"])
        settled = d["state"] in ("succeeded", "failed", "stopped", "abandoned")
        if not settled:
            d["state"] = "stopped"
        d.update(liveness="exited", terminalState="released")
        _save(state_path, state)
        return _ok({"dispatchId": dispatch, "state": d["state"], "alreadySettled": settled,
                    "processAction": "none" if settled else "closed_agent_terminal"})
    if cmd == "worker-abandon":
        d["state"] = "abandoned"  # Orca leaves the process running: liveness does not change
        _save(state_path, state)
        return _ok({"dispatchId": dispatch, "state": "abandoned", "processAction": "none",
                    "warning": "Possibly-live resources were retained."})
    return _err("unknown_command", f"fake orca does not support {cmd}", 2)


# -- test helpers -------------------------------------------------------------------------------------

def state(path: Path) -> dict:
    return _load(path)


def update(path: Path, fn) -> dict:
    s = _load(path)
    fn(s)
    _save(path, s)
    return s


def report(path: Path, dispatch: str, state_: str = "succeeded", files: dict | None = None, **fields) -> None:
    """The worker writes `files` into its stage and reports (worker_done)."""
    def go(s):
        d = next(x for x in s["dispatches"] if x["dispatchId"] == dispatch)
        brief = s["tasks"][d["taskId"]]["brief"]
        stage = Path(re.search(r"^MALACLAW-STAGE: (.+)$", brief, re.M).group(1))
        for rel, text in (files or {}).items():
            (stage / "out" / rel).parent.mkdir(parents=True, exist_ok=True)
            (stage / "out" / rel).write_text(text)
        d.update(state=state_, liveness="exited", **fields)
    update(path, go)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
