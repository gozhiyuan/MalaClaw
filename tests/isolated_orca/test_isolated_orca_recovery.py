"""Soft deadline, resume, orphans, crash recovery and usage limits against the isolated runtime."""
import json
import os
import signal
import threading
import time
import uuid

import pytest

import runtime
from conftest import wait_until

TRIALS = int(os.environ.get("MALACLAW_ISOLATED_ORCA_DEADLINE_TRIALS", "10"))
WALL = int(os.environ.get("MALACLAW_ISOLATED_ORCA_DEADLINE_WALL", "60"))


def p95(values):
    s = sorted(values)
    return s[min(len(s) - 1, max(0, int(round(0.95 * len(s) + 0.5)) - 1))]


def test_soft_deadline_overrun_is_measured(proof):
    """Workers that never finish, with the enforcing collect delayed past the deadline by 0..18 s. One Orca
    attempt is live at a time per MalaClaw home, so each trial runs under its own home."""
    from proofs import Proof

    trials = []
    for i in range(TRIALS):
        (proof.tmp / f"trial{i}").mkdir()
        own = Proof(proof.root, proof.tmp / f"trial{i}", proof.record)
        proof.subproofs.append(own)
        pf = own.pidfile(f"deadline{i}")
        res = own.start(own.job({"files": {"bundle/a.txt": f"partial {i}"}, "pidfile": str(pf),
                                 "finish": "hang"}, wall=WALL, name=f"deadline{i}"))
        assert res["result"] == "running", res
        trials.append({"i": i, "proof": own, "run": res["run"], "dispatch": res["dispatch"], "pidfile": pf,
                       "delay": 2 * i, "deadline": own.attempt(res["run"])["deadline_at"]})
    assert all(wait_until(lambda t=t: t["proof"].pids(t["pidfile"]), 90) for t in trials)

    def enforce(t):
        proof = t["proof"]
        agent = proof.pids(t["pidfile"])["agent"]
        while time.time() < t["deadline"] + t["delay"]:
            time.sleep(0.05)
        t["first_collect"] = time.time()
        while True:
            t["collect"] = proof.collect(t["run"])
            if t["collect"].get("result") not in ("running", "pending", "unknown"):
                break
            time.sleep(2)
        t["collect_done"] = time.time()
        while runtime.alive(agent) and time.time() < t["collect_done"] + 30:
            time.sleep(0.05)
        t["stopped"] = time.time()
        t["agent_alive_after"] = runtime.alive(agent)

    threads = [threading.Thread(target=enforce, args=(t,)) for t in trials]
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    rows = []
    for t in trials:
        run = t["proof"].run_row(t["run"])
        rows.append({"trial": t["i"], "enforce_delay_s": t["delay"],
                     "first_collect_minus_deadline_s": round(t["first_collect"] - t["deadline"], 3),
                     "stop_minus_deadline_s": round(t["stopped"] - t["deadline"], 3),
                     "stop_latency_s": round(t["stopped"] - t["first_collect"], 3),
                     "collect": t["collect"], "run": f"{run['exec_status']}/{run['reason']}",
                     "partial": any(a["kind"] == "partial" for a in t["proof"].artifacts(t["run"])),
                     "agent_alive_after": t["agent_alive_after"]})
    over = [r["stop_minus_deadline_s"] for r in rows]
    latency = [r["stop_latency_s"] for r in rows]
    summary = {"wall_seconds": WALL, "trials": len(rows), "max_overrun_s": max(over), "p95_overrun_s": p95(over),
               "max_stop_latency_s": max(latency), "p95_stop_latency_s": p95(latency),
               "max_enforce_delay_s": max(r["enforce_delay_s"] for r in rows)}
    proof.record("soft_deadline", {"summary": summary, "rows": rows})
    assert all(r["run"] == "interrupted/timeout" and r["partial"] and not r["agent_alive_after"] for r in rows), rows


def test_resume_seeds_snapshot_and_keeps_deletions(proof):
    counter, l2, l3 = proof.tmp / "counter", proof.tmp / "l2.json", proof.tmp / "l3.json"
    pf = proof.pidfile("resume")
    scenario = {"counter": str(counter), "pidfile": str(pf), "turns": [
        {"files": {"bundle/a.txt": "a", "bundle/b.txt": "b"}, "finish": "hang"},
        {"listing": str(l2), "delete": ["bundle/b.txt"], "files": {"bundle/c.txt": "c"}, "finish": "hang"},
        {"listing": str(l3), "files": {"bundle/s.txt": "final"}, "finish": "done"}]}
    res = proof.start(proof.job(scenario, wall=20, name="resume"))
    run, steps = res["run"], [res]
    for listing in (l2, None):
        wait_until(lambda: counter.exists() and pf.exists(), 60)
        time.sleep(max(0, proof.attempt(run)["deadline_at"] - time.time()) + 0.5)
        steps.append(proof.collect(run))  # past the soft deadline: stop, publish partial, interrupted
        pf.unlink(missing_ok=True)
        steps.append(proof.resume(run))
    wait_until(lambda: l3.exists() and (proof.show(steps[-1][1]["dispatch"]).get("result") or {}).get("state")
               == "succeeded", 60)
    steps.append(proof.collect_until(run))
    dispatches = [json.loads(a["backend_handle"]).get("dispatch_id") for a in proof.attempts(run)]
    links = [(proof.show(d, full=True).get("result") or {}).get("dispatch", {}).get("retryOfDispatchId")
             for d in dispatches]
    proof.record("resume_snapshot", {"steps": steps, "seeded_2": json.loads(l2.read_text()),
                                     "seeded_3": json.loads(l3.read_text()), "dispatches": dispatches,
                                     "retry_links": links, "artifacts": proof.artifacts(run),
                                     "run": proof.run_row(run)})
    assert json.loads(l2.read_text()) == ["bundle/a.txt", "bundle/b.txt"]
    assert json.loads(l3.read_text()) == ["bundle/a.txt", "bundle/c.txt"]  # b stays deleted
    assert links == [None, None, None]  # each attempt has its own Task; MalaClaw records the predecessor
    assert [json.loads(a["backend_handle"]).get("predecessor") for a in proof.attempts(run)] == \
        [None, dispatches[0], dispatches[1]]
    assert steps[-1]["result"] == "completed"


def test_late_report_from_a_replaced_dispatch_is_refused(proof):
    counter, pf = proof.tmp / "counter", proof.pidfile("late")
    scenario = {"counter": str(counter), "pidfile": str(pf), "turns": [
        {"files": {"bundle/a.txt": "a"}, "finish": "hang"},
        {"files": {"bundle/s.txt": "new"}, "finish": "hang"}]}
    res = proof.start(proof.job(scenario, wall=15, name="late"))
    run, old = res["run"], res["dispatch"]
    wait_until(lambda: pf.exists(), 60)
    time.sleep(max(0, proof.attempt(run)["deadline_at"] - time.time()) + 0.5)
    interrupted = proof.collect(run)
    _rc, resumed = proof.resume(run)
    wait_until(lambda: counter.exists() and counter.read_text() == "2", 60)
    # The old dispatch reports after its replacement started (an operator or a stray process could do this).
    rc, late, err = runtime.orca(proof.root, "orchestration", "send", "--from",
                                 (proof.show(old).get("result") or {}).get("terminal") or proof.meta["coordinator"],
                                 "--type", "worker_done", "--subject", "late", "--body", "late report",
                                 "--task-id", proof.handle(run)["task_id"], "--dispatch-id", old,
                                 "--outcome", "succeeded")
    before = proof.run_row(run)
    stale = proof.collect(run, dispatch=old)
    after = proof.run_row(run)
    proof.record("late_report", {"interrupted": interrupted, "resumed": resumed,
                                 "late_send": {"rc": rc, "reply": late, "stderr": err}, "collect_old": stale,
                                 "run_before": before, "run_after": after,
                                 "old_show": proof.show(old).get("result")})
    assert stale["result"] == "refused" and before == after
    assert proof.cancel(run) in ("cancelled", "already_ended")


def test_fallback_links_new_dispatch_to_failed_one(proof):
    counter = proof.tmp / "counter"
    scenario = {"counter": str(counter), "turns": [{"files": {"bundle/a.txt": "a"}, "finish": "failed"},
                                                   {"files": {"bundle/s.txt": "ok"}, "finish": "done"}]}
    res = proof.start(proof.job(scenario, name="fallback"))
    run, first = res["run"], res["dispatch"]
    wait_until(lambda: (proof.show(first).get("result") or {}).get("state") == "failed", 60)
    waiting = proof.collect(run)  # the failed worker's agent is still idle at its prompt: no inventory yet
    refused = proof.resume(run, agent="codex")  # so the attempt is still live and a resume is refused
    t = time.time()
    wait_until(lambda: (proof.show(first).get("result") or {}).get("liveness") == "exited", 300, 2)
    released_after = round(time.time() - t, 1)
    failed = proof.collect_until(run)
    rc, again = proof.resume(run, agent="codex")
    second = again["dispatch"]
    wait_until(lambda: (proof.show(second).get("result") or {}).get("state") == "succeeded", 60)
    full = proof.show(second, full=True)["result"]
    done = proof.collect_until(run)
    proof.record("fallback", {"before_release": waiting, "failed": failed, "resume_before_release": refused,
                              "auto_release_after_s": released_after, "resume": again, "second_dispatch": full["dispatch"],
                              "second_agent": full["worker"]["startOptions"]["launch"],
                              "first_dispatch": proof.show(first, full=True)["result"]["dispatch"],
                              "handle": proof.handle(run), "collect": done, "attempts": proof.attempts(run)})
    assert waiting["result"] == "awaiting_exit" and refused[0] != 0
    assert failed["result"] == "failed" and rc == 0
    assert full["dispatch"]["retryOfDispatchId"] is None and proof.handle(run)["predecessor"] == first
    assert proof.handle(run)["dispatch_id"] == second
    assert full["worker"]["startOptions"]["launch"]["effective"]["agent"] == "codex"
    assert done["result"] == "completed"


def test_lost_start_reply_is_reconciled_by_dispatch(proof):
    t0 = time.time()
    proof.faults(drop_start_reply=True)
    res = proof.start(proof.job({"files": {"bundle/s.txt": "ok"}}, name="lostreply"))
    proof.faults()
    run = res["run"]
    uncertain = proof.attempt(run)["phase"]
    rec = proof.reconcile(run)
    h = proof.handle(run)
    proof.dispatches.append(h.get("dispatch_id"))
    wait_until(lambda: (proof.show(h["dispatch_id"]).get("result") or {}).get("state") == "succeeded", 60)
    done = proof.collect_until(run)
    starts = [c for c in proof.orca_calls(t0) if c["args"][1] == "worker-start"]
    proof.record("lost_reply", {"start": res, "phase_after_start": uncertain, "reconcile": rec, "handle": h,
                                "worker_starts": len(starts), "task_dispatches": proof.task_dispatches(h["task_id"]),
                                "collect": done})
    assert res["result"] == "uncertain" and uncertain == "uncertain" and rec == "adopted"
    assert len(starts) == 1 and len(proof.task_dispatches(h["task_id"])) == 1 and done["result"] == "completed"


# What Orca leaves running, by how a worker ends. These record the installed Orca's behaviour; a change in it
# fails the expectation and should be re-read, not silently accepted.
TREE = ["child", "bg", "nohup", "setsid", "doublefork"]
TREE_SURVIVORS = {
    "stop-after-report": {"agent", "child", "bg", "nohup", "setsid", "doublefork"},  # settled: stop does nothing
    "auto-release": {"bg", "nohup", "setsid", "doublefork"},  # the terminal closes: only the agent and its child go
    "cancel": {"bg", "nohup", "setsid", "doublefork"},  # worker-stop of a running dispatch: the same
}


@pytest.mark.parametrize("ending", list(TREE_SURVIVORS))
def test_worker_tree_survivors_by_ending(proof, ending):
    """Orca's behaviour, and MalaClaw's answer to it: every ending with survivors is quarantined, never
    collected. Which survivors the inventory caught (and which escaped) is recorded by kind."""
    pf = proof.pidfile("tree")
    finish = "hang" if ending == "cancel" else "done"
    res = proof.start(proof.job({"files": {"bundle/s.txt": "ok"}, "spawn": TREE, "pidfile": str(pf),
                                 "finish": finish}, name="tree"))
    assert wait_until(lambda: proof.pids(pf), 60), res
    pids = proof.pids(pf)
    done = stop = None
    rc, err = 0, ""
    if ending != "cancel":
        wait_until(lambda: (proof.show(res["dispatch"]).get("result") or {}).get("state") == "succeeded", 60)
        done = proof.collect(res["run"])  # the agent has not exited yet: no inventory, nothing collected
    alive_before = proof.survivors(pids)
    t = time.time()
    if ending == "stop-after-report":
        rc, stop, err = runtime.orca(proof.root, "orchestration", "worker-stop", "--dispatch", res["dispatch"])
    elif ending == "auto-release":  # Orca releases a finished worker's terminal by itself at autoReleaseAt
        wait_until(lambda: (proof.show(res["dispatch"]).get("result") or {}).get("liveness") == "exited", 300, 2)
    else:
        stop = proof.cancel(res["run"])
    time.sleep(5)
    after = proof.survivors(pids)
    final = proof.collect_until(res["run"]) if ending != "cancel" else None
    caught = {int(s["pid"]) for s in json.loads(proof.quarantine_row(res["run"])["evidence_json"])["survivors"]} \
        if proof.quarantine_row(res["run"]) else set()
    at_inventory = proof.survivors(pids)  # a kind gone by the final inventory exited; it did not escape
    by_kind = {k: ("caught" if v in caught else "escaped" if k in at_inventory else "exited")
               for k, v in pids.items() if k in after}
    proof.record(f"tree_{ending}", {"pids": pids, "collect": done, "alive_before": alive_before,
                                    "ended_after_s": round(time.time() - t, 1),
                                    "stop": {"rc": rc, "reply": stop, "stderr": err}, "alive_after": after,
                                    "alive_at_inventory": at_inventory, "final": final, "survivors_by_kind": by_kind,
                                    "show": proof.show(res["dispatch"]).get("result"),
                                    "run": proof.run_row(res["run"])})
    assert rc == 0 and (done is None or done["result"] == "awaiting_exit"), done
    if ending == "cancel":
        assert stop == "quarantined"
    else:
        assert final["result"] == "quarantined" and final["class"] == "known_survivor", final
    assert set(after) == TREE_SURVIVORS[ending], after
    assert {"bg", "nohup"} <= {k for k, v in by_kind.items() if v == "caught"}, by_kind


def test_runtime_crash_is_reported_truthfully(proof):
    """The runtime is SIGKILLed while a worker runs, then restarted. The keeper runs the runtime directly as its
    own child (Orca's bundled node with orcad-server.js), bypassing the `orca serve` launcher, which only
    re-spawns the runtime and forwards signals. The crash therefore covers the runtime, not the launcher."""
    beat, pf = proof.tmp / "heartbeat", proof.pidfile("crash")
    res = proof.start(proof.job({"files": {"bundle/a.txt": "a"}, "heartbeat": str(beat), "pidfile": str(pf),
                                 "finish": "hang"}, name="crash"))
    run, d = res["run"], res["dispatch"]
    wait_until(lambda: beat.exists(), 60)
    before = proof.show(d).get("result")
    runtime_before = runtime.runtime_pid(proof.root)
    keeper_child = runtime.keeper(proof.root)["serve"]
    killed = runtime.crash_serve(proof.root)  # the keeper SIGKILLs the runtime, its own child, through the handle
    t_kill = time.time()
    assert killed["asked"] == "crash" and [s[0] for s in killed["signals"]] == ["SIGKILL"], killed
    assert killed["returncode"] == -signal.SIGKILL and killed["serve"] == keeper_child == runtime_before, killed
    assert wait_until(lambda: not runtime.alive(runtime_before), 10)  # the old runtime is gone before restart
    time.sleep(3)
    beat_during = beat.stat().st_mtime > t_kill + 1
    runtime.start_serve(proof.root)
    verify = runtime.verify(proof.root)  # the restarted runtime is proven isolated before anything else runs
    t_up = time.time()
    shows = []
    for _ in range(10):
        shows.append(proof.show(d).get("result"))
        time.sleep(2)
    beat_after = beat.stat().st_mtime > t_up + 5
    collected = proof.collect(run)
    resume_rc, resume = proof.resume(run)
    proof.record("runtime_crash", {"crashed_serve": killed, "runtime_pid_before": runtime_before,
                                   "runtime_alive_after_crash": runtime.alive(runtime_before or 0), "before": before, "after": shows,
                                   "heartbeat_while_down": beat_during, "heartbeat_after_restart": beat_after,
                                   "collect": collected, "attempt": proof.attempt(run), "run": proof.run_row(run),
                                   "resume": [resume_rc, resume], "isolation_after_restart": verify})
    final = shows[-1] or {}
    assert beat_during and beat_after  # the worker kept running through the crash and after the restart
    assert final.get("liveness") == "unverifiable", final  # the new runtime cannot vouch for it, and says so
    assert collected["result"] == "quarantined" and resume_rc == 3, (collected, resume)


def test_cli_killed_between_start_and_reply_recovers_by_dispatch(proof):
    t0 = time.time()
    held = proof.root / "logs" / "start-reply-held"
    held.unlink(missing_ok=True)
    proof.faults(hold_start_reply=60)
    p = proof.mc_popen("orca", "start", str(proof.job({"files": {"bundle/s.txt": "ok"}}, name="clikill")))
    assert wait_until(held.exists, 90)
    p.send_signal(signal.SIGKILL)  # our own unreaped child (MalaClaw), between the start request and its reply
    p.wait()
    proof.faults()
    with proof._db() as c:
        run = c.execute("SELECT run_id FROM attempts ORDER BY reserved_at DESC LIMIT 1").fetchone()[0]
    phase = proof.attempt(run)["phase"]
    first = proof.collect(run)
    h = proof.handle(run)
    proof.dispatches.append(h.get("dispatch_id"))
    wait_until(lambda: h.get("dispatch_id") and (proof.show(h["dispatch_id"]).get("result") or {}).get("state")
               == "succeeded", 60)
    done = proof.collect_until(run)
    starts = [c for c in proof.orca_calls(t0) if c["args"][1] == "worker-start"]
    proof.record("cli_killed", {"phase_after_kill": phase, "collect_reconciles": first, "handle": h,
                                "worker_starts": len(starts), "task_dispatches": proof.task_dispatches(h["task_id"]),
                                "collect": done})
    assert phase == "dispatching" and h.get("dispatch_id")
    assert len(starts) == 1 and len(proof.task_dispatches(h["task_id"])) == 1
    assert "completed" in (first.get("result"), done.get("result"), done.get("outcome"))


def test_usage_limit_exit_without_report(proof):
    counter = proof.tmp / "counter"
    scenario = {"counter": str(counter), "turns": [{"files": {"bundle/a.txt": "a"}, "finish": "quota"},
                                                   {"files": {"bundle/s.txt": "ok"}, "finish": "done"}]}
    res = proof.start(proof.job(scenario, name="quota"))
    run, first = res["run"], res["dispatch"]
    wait_until(lambda: counter.exists(), 60)
    time.sleep(10)
    show = proof.show(first).get("result")
    full = proof.show(first, full=True).get("result")
    rc_read, read, _ = runtime.orca(proof.root, "orchestration", "worker-read", "--dispatch", first)
    collected = proof.collect(run)
    record = {"show": show, "full_dispatch": (full or {}).get("dispatch"), "worker_read": read,
              "collect": collected, "run": proof.run_row(run), "artifacts": proof.artifacts(run)}
    rc, again = proof.resume(run, agent="codex") if collected.get("result") == "provider_quota" else (None, None)
    if again and isinstance(again, dict) and again.get("dispatch"):
        second = again["dispatch"]
        wait_until(lambda: (proof.show(second).get("result") or {}).get("state") == "succeeded", 60)
        record.update(resume=again, second_dispatch=proof.show(second, full=True)["result"]["dispatch"],
                      handle=proof.handle(run), attempts=proof.attempts(run), collect_second=proof.collect(run),
                      usage=proof.usage(run))
    proof.record("usage_limit", record)
    assert collected["result"] in ("provider_quota", "quarantined"), collected


def test_request_receipts_across_runtime_restarts(proof):
    """Orca behaviour only (MalaClaw never replays): what the installed version keeps for a caller-chosen request
    id. A replay at once, the same id with different arguments, and `request-show`; then the same after the
    isolated runtime is stopped and started again, and after it is killed outright and started again. Recorded as
    observed. On 1.4.308 the receipt is durable: it survives both restarts unchanged, every replay returns the
    original dispatch without a second launch, and reuse with different arguments is refused. `request-show`
    names no expiry, so how long a receipt is kept is not observable here and is not claimed."""
    brief = proof.tmp / "retention.md"
    brief.write_text('request retention probe\n\nFAKE-AGENT: {"finish": "done"}\n')
    tasks = []
    for title in ("retention-a", "retention-b"):
        _rc, task, _ = runtime.coordinator_orca(proof.root, "task-create", "--spec-file", str(brief),
                                                "--task-title", title, "--run", proof.meta["run"])
        tasks.append(task["result"]["taskId"])
    rid = str(uuid.uuid4())

    def start(task):
        rc, data, err = runtime.coordinator_orca(
            proof.root, "worker-start", "--task", task, "--worktree", f"path:{proof.meta['worktree']}",
            "--agent", "claude", "--run", proof.meta["run"], "--retry-request", rid)
        d = (data.get("result") or {}).get("dispatchId")
        if d:
            proof.dispatches.append(d)
        return {"rc": rc, "dispatch": d, "error_code": (data.get("error") or {}).get("code")}

    def show():
        rc, data, _err = runtime.orca(proof.root, "orchestration", "request-show", "--request", rid)
        return {"rc": rc, "result": data.get("result")}

    def restart(how):
        """End the bound runtime through its keeper (a stop, or a SIGKILL as a crash would), prove that this
        instance ended as asked and is gone, then start and bind a replacement."""
        assert runtime.serve_running(proof.root)
        old = runtime.keeper(proof.root)["serve"]
        assert old == runtime.runtime_pid(proof.root), "the keeper's child is not the bound runtime"
        ended = runtime.stop_serve(proof.root) if how == "stop" else runtime.crash_serve(proof.root)
        signals = [s[0] for s in ended.get("signals", [])]
        assert ended.get("serve") == old and ended.get("asked") == how, ended  # this instance, not an earlier one
        if how == "stop":
            assert signals == ["SIGINT"] and ended.get("returncode") == 0, ended  # stopped, without escalation
        else:
            assert signals == ["SIGKILL"] and ended.get("returncode") == -signal.SIGKILL, ended
        assert wait_until(lambda: not runtime.alive(old), 10)  # the old instance is gone before the restart
        new = runtime.start_serve(proof.root)
        runtime.verify(proof.root)  # the restarted runtime is proven isolated before anything else runs
        assert new != old and runtime.keeper(proof.root)["serve"] == new == runtime.runtime_pid(proof.root)
        return {"asked": ended["asked"], "signals": signals, "returncode": ended["returncode"],
                "old_instance_gone": True, "replacement_bound": True}

    first = start(tasks[0])
    again = start(tasks[0])
    other = start(tasks[1])
    shows, replays, restarts = {"before": show()}, {}, {}
    for how in ("stop", "crash"):
        restarts[how] = restart(how)
        shows[how] = show()
        replays[how] = start(tasks[0])
    counts = [len(proof.task_dispatches(t)) for t in tasks]  # from complete inventories only (it fails otherwise)
    receipt = shows["before"]["result"] or {}
    proof.record("request_retention", {
        "first": first, "replay_at_once": again, "same_id_other_task": other, "restarts": restarts,
        "replays_after_restart": replays, "request_show": shows,
        "request_show_fields": sorted(receipt), "receipt_fields": sorted(receipt.get("receipt") or {}),
        "show_unchanged_by_restarts": all(shows[h]["result"] == receipt for h in restarts),
        "dispatches_per_task": counts})
    assert first["rc"] == 0 and first["dispatch"], first
    assert again["dispatch"] == first["dispatch"], again
    assert other["rc"] != 0 and other["error_code"] == "request_mismatch" and not other["dispatch"], other
    assert receipt.get("state") == "completed" and receipt["receipt"]["dispatchId"] == first["dispatch"], receipt
    assert not any("expir" in k.lower() for k in receipt), sorted(receipt)
    for how in restarts:
        assert shows[how]["rc"] == 0 and shows[how]["result"] == receipt, (how, shows[how])
        assert replays[how]["rc"] == 0 and replays[how]["dispatch"] == first["dispatch"], (how, replays[how])
    assert counts == [1, 0], counts
