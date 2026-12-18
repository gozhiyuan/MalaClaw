"""Worker lifecycle on the real `worker-start --agent` path, and cancel, against the isolated runtime."""
import time
import uuid

import runtime
from conftest import wait_until


def settled(proof, dispatch, timeout=60, states=("succeeded", "failed", "stopped", "cancelled", "abandoned")):
    return wait_until(lambda: (proof.show(dispatch).get("result") or {}).get("state") in states and
                      proof.show(dispatch)["result"], timeout)


def test_fake_agent_goes_through_the_agent_launch_path(proof):
    t0 = time.time()
    res = proof.start(proof.job({"files": {"bundle/s.txt": "draft"}}, name="fidelity"))
    assert res["result"] == "running" and res["dispatch"], res
    show = settled(proof, res["dispatch"])
    full = proof.show(res["dispatch"], full=True)["result"]
    events = proof.agent_log(t0)
    launch = next(e for e in events if "argv" in e and "--plugin-dir" in e["argv"])
    hooks = [e["hook"] for e in events if e.get("pid") == launch["pid"] and "hook" in e]
    collected = proof.collect_until(res["run"])
    again = proof.collect(res["run"])
    proof.record("fidelity", {"start": res, "show": show, "full_worker": full["worker"],
                              "full_dispatch": full["dispatch"], "agent_argv": launch["argv"][1:], "hooks": hooks,
                              "collect": collected, "collect_again": again,
                              "start_call": [c for c in proof.orca_calls(t0) if c["args"][1] == "worker-start"]})
    assert full["worker"]["startOptions"]["agent"] == "claude"
    assert full["worker"]["startOptions"]["mode"]["mode"] == "terminal"
    assert launch["argv"][0].endswith("/bin/claude")
    assert hooks[:3] == ["SessionStart", "UserPromptSubmit", "Stop"]
    assert show["state"] == "succeeded"
    assert collected["result"] == "completed" and again == {"result": "already_collected", "outcome": "completed",
                                                                  "containment": "unverified"}


def test_worker_that_exits_without_report(proof):
    res = proof.start(proof.job({"files": {"bundle/a.txt": "partial"}, "finish": "exit", "exit_code": 0},
                                name="noreport"))
    assert res["result"] == "running", res
    seen = []

    def changed():
        r = proof.show(res["dispatch"]).get("result") or {}
        seen.append({k: r.get(k) for k in ("state", "stage", "liveness", "terminalState", "lastError")})
        return r.get("state") not in ("starting", "ready", "running", "working") and r
    show = wait_until(changed, 90, every=2)
    collected = proof.collect(res["run"])
    proof.record("exit_without_report", {"start": res, "timeline": seen, "final": show,
                                         "full": proof.show(res["dispatch"], full=True).get("result"),
                                         "collect": collected, "run": proof.run_row(res["run"])})
    assert collected["result"] in ("failed", "awaiting_exit", "quarantined", "running"), collected


def test_abandon_fences_without_stopping(proof):
    pf = proof.pidfile("abandon")
    res = proof.start(proof.job({"pidfile": str(pf), "finish": "hang"}, name="abandon"))
    assert wait_until(lambda: proof.pids(pf), 60)
    rc, data, err = runtime.orca(proof.root, "orchestration", "worker-abandon", "--dispatch", res["dispatch"])
    time.sleep(2)
    alive = proof.survivors(proof.pids(pf))
    show = proof.show(res["dispatch"]).get("result")
    collected = proof.collect(res["run"])
    rc2, stop, err2 = runtime.orca(proof.root, "orchestration", "worker-stop", "--dispatch", res["dispatch"])
    time.sleep(2)
    proof.record("abandon", {"abandon": {"rc": rc, "reply": data, "stderr": err}, "alive_after": alive,
                             "show": show, "collect": collected,
                             "stop_after_abandon": {"rc": rc2, "reply": stop, "stderr": err2},
                             "alive_after_stop": proof.survivors(proof.pids(pf))})
    assert rc == 0 and data.get("ok"), data
    assert alive, "abandon is documented not to stop the process"
    # abandoned but still running: a lost worker, quarantined as an observation gap, never a reported failure
    assert collected["result"] == "quarantined" and collected["class"] == "observation_gap", collected
    assert proof.attempt(res["run"])["phase"] == "quarantined"


def test_worker_list_pages_with_next_cursor(proof):
    rows, cursor, pages = [], None, []
    while True:
        rc, data, _ = runtime.orca(proof.root, "orchestration", "worker-list", "--run", proof.meta["run"],
                                   "--limit", "2", *(["--cursor", cursor] if cursor else []))
        pages.append({k: v for k, v in data["result"].items() if k != "workers"} | {"n": len(data["result"]["workers"])})
        rows += data["result"]["workers"]
        cursor = data["result"].get("nextCursor")
        if not cursor or len(pages) > 50:
            break
    proof.record("worker_list_pages", {"pages": pages, "sample_row": rows[:1]})
    assert len(pages) >= 2 and len({r["dispatchId"] for r in rows}) == len(rows)


def test_replayed_request_id_returns_the_same_dispatch(proof):
    """Orca behaviour only: a caller-chosen request ID on the first start, then the same ID again."""
    brief = proof.tmp / "rr.md"
    brief.write_text('request id probe\n\nFAKE-AGENT: {"finish": "hang"}\n')
    _rc, task, _ = runtime.coordinator_orca(proof.root, "task-create", "--spec-file", str(brief), "--task-title",
                                            "rr-probe", "--run", proof.meta["run"])
    tid = task["result"]["taskId"]
    rid = str(uuid.uuid4())
    args = ["worker-start", "--task", tid, "--worktree", f"path:{proof.meta['worktree']}", "--agent", "claude",
            "--run", proof.meta["run"], "--retry-request", rid]
    _rc, first, _ = runtime.coordinator_orca(proof.root, *args)
    _rc, again, _ = runtime.coordinator_orca(proof.root, *args)
    proof.dispatches.append(first["result"]["dispatchId"])
    _rc, req, _ = runtime.orca(proof.root, "orchestration", "request-show", "--request", rid)
    rows = proof.task_dispatches(tid)
    proof.record("request_replay", {"first": first, "replay": again, "request_show": req, "dispatches": rows})
    assert first["result"]["dispatchId"] == again["result"]["dispatchId"] and len(rows) == 1


def test_cancel_stops_worker_tree(proof):
    pf = proof.pidfile("cancel")
    res = proof.start(proof.job({"files": {"bundle/a.txt": "partial"}, "spawn": ["child"], "pidfile": str(pf),
                                 "finish": "hang"}, name="cancel"))
    assert wait_until(lambda: proof.pids(pf), 60)
    pids = proof.pids(pf)
    t = time.time()
    out = proof.cancel(res["run"])
    gone = wait_until(lambda: not proof.survivors(pids), 15, every=0.2)
    proof.record("cancel", {"start": res, "pids": pids, "cancel": out, "stopped_within_s": time.time() - t,
                            "survivors": proof.survivors(pids), "artifacts": proof.artifacts(res["run"]),
                            "run": proof.run_row(res["run"]), "show": proof.show(res["dispatch"]).get("result"),
                            "stop_call": [c for c in proof.orca_calls(t) if c["args"][1] == "worker-stop"]})
    assert out == "cancelled" and gone
    assert any(a["kind"] == "partial" and "bundle/a.txt" in a["files"] for a in proof.artifacts(res["run"]))


def test_cancel_of_worker_that_ignores_signals(proof):
    pf = proof.pidfile("stubborn")
    res = proof.start(proof.job({"files": {"bundle/a.txt": "partial"}, "spawn": ["child"], "pidfile": str(pf),
                                 "ignore_signals": True, "finish": "hang"}, name="stubborn"))
    assert wait_until(lambda: proof.pids(pf), 60)
    pids = proof.pids(pf)
    t = time.time()
    out = proof.cancel(res["run"])
    wait_until(lambda: not proof.survivors(pids), 15, every=0.5)
    survivors = proof.survivors(pids)
    second = proof.resume(res["run"])
    proof.record("cancel_stubborn", {"start": res, "pids": pids, "cancel": out, "survivors_after_15s": survivors,
                                     "run": proof.run_row(res["run"]), "attempt": proof.attempt(res["run"]),
                                     "show": proof.show(res["dispatch"]).get("result"),
                                     "resume_after": second,
                                     "stop_call": [c for c in proof.orca_calls(t) if c["args"][1] == "worker-stop"]})
    # Either Orca confirms a stop that really ended the tree, or MalaClaw quarantines the attempt.
    assert (out == "cancelled" and not survivors) or out == "quarantined", (out, survivors)
