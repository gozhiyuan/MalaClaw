"""What the observer can and cannot see on the real machine, against the isolated runtime, with fake agents only.

An inventory the real scanner cannot complete is an observation gap and a quarantine. A survivor built to fall
between two polls, as a daemon whose environment macOS hides, is not seen at all: the attempt completes, and its
result still says containment is unverified, because that is all the observer can claim.
"""
import json
from pathlib import Path

from conftest import wait_until
from proofs import bracket, fresh_trials, wait_poll


def test_an_attempt_folder_the_scanner_cannot_list_is_a_gap_and_a_quarantine(proof):
    """The worker leaves a directory with no permissions in its output folder. The file system denies the
    observer's scan of the attempt folder (a real permission error, not a mocked one), so the inventory is
    incomplete: an observation gap, a quarantine, and nothing collected or published."""
    res = proof.start(proof.job({"files": {"bundle/s.txt": "ok"}, "locked_dir": "bundle/locked"}, name="locked"))
    run = res["run"]
    assert res["result"] == "running", res
    locked = Path(proof.attempt(run)["workdir"]) / "out" / "bundle" / "locked"
    try:
        assert wait_until(locked.exists, 90)
        final = proof.collect_until(run)
        rec = proof.observation(run)
        q = proof.quarantine_row(run)
        gaps = json.loads(rec["gaps_json"])
        evidence = json.loads(q["evidence_json"]) if q else {}
        observation = {"locked_mode": oct(locked.stat().st_mode & 0o777), "collect": final,
                       "gap_kinds": sorted({g.split(":", 1)[0] for g in gaps}),
                       "denied": any(g.startswith("folder_scan_failed:") and "Permission denied" in g for g in gaps),
                       "quarantine_class": q["class"] if q else None,
                       "evidence_gap_kinds": sorted({g.split(":", 1)[0] for g in evidence.get("gaps", [])}),
                       "phase": proof.attempt(run)["phase"], "artifacts": len(proof.artifacts(run)),
                       "run": proof.run_row(run)}
    finally:
        if locked.is_dir():
            locked.chmod(0o700)  # give the folder back to teardown
    proof.record("unreadable_folder", observation)
    assert observation["denied"] and "folder_scan_failed" in observation["evidence_gap_kinds"], observation
    assert final["result"] == "quarantined" and final["class"] == "observation_gap", final
    assert observation["quarantine_class"] == "observation_gap" and observation["phase"] == "quarantined"
    assert observation["artifacts"] == 0


TRIALS = 3  # fresh attempts allowed when a trial cannot be judged (a later poll overwrote poll N+1 too soon)
# Each trial runs under its own MalaClaw home: a trial that could not be judged may still have quarantined its
# attempt, which holds its home's only live-attempt slot.


def detach_trial(proof, k: int) -> dict:
    """One attempt: the agent starts the daemon right after poll N; returns what was observed."""
    pf, go = proof.pidfile(f"missed{k}"), proof.tmp / f"detach{k}.go"
    res = proof.start(proof.job({"files": {"bundle/s.txt": "ok"}, "pidfile": str(pf), "detach_on": str(go)},
                                name=f"missed{k}"))
    run = res["run"]
    assert res["result"] == "running", res
    read = lambda: proof.observation(run)  # noqa: E731
    assert wait_until(lambda: "agent" in proof.pids(pf), 90)
    assert wait_until(lambda: json.loads((read() or {}).get("root_json") or "{}").get("roots"), 60)
    polled = wait_poll(read, read()["polls"], 10)  # poll N, committed: the row that satisfied the wait
    assert polled, "the watcher stopped polling"
    go.write_text("")  # the agent starts the daemon within milliseconds
    nxt = wait_poll(read, polled["polls"], 10)  # the first row read after poll N, kept as read
    assert nxt, "the watcher stopped polling"
    assert wait_until(lambda: "detached" in proof.pids(pf), 30)
    pid = proof.pids(pf)["detached"]
    at = json.loads(Path(str(go) + ".at").read_text())  # {"start", "end"} of the fork sequence
    verdict = bracket(polled, nxt, at["start"], at["end"])
    assert wait_poll(read, polled["polls"] + 3, 15), "no further polls while the daemon ran"
    final = proof.collect_until(run)
    alive = proof.survivors({"detached": pid})
    rec = read()
    q = proof.quarantine_row(run)
    return {"bracket": verdict, "poll_n": polled["polls"], "next_read": nxt["polls"],
            "fork_after_poll_n_s": round(at["start"] - polled["last_poll_at"], 3),
            "poll_n1_after_sleeper_s": round(nxt["last_poll_at"] - at["end"], 3) if verdict != "inconclusive"
            else None, "polls": rec["polls"], "alive_when_decided": "detached" in alive,
            "tracked": str(pid) in json.loads(rec["tracked_json"]),
            "in_evidence": bool(q) and pid in {s["pid"] for s in json.loads(q["evidence_json"])["survivors"]},
            "quarantined": q is not None, "gaps": json.loads(rec["gaps_json"]), "collect": final}


def test_a_survivor_that_detaches_between_polls_is_missed_and_containment_stays_unverified(proof):
    """The observational limit, built on purpose. Right after a poll the agent starts a daemon: new session,
    second fork, the middle process gone, no terminal, no open file in the attempt folder, and /bin/sh, whose
    environment (and so its marker) macOS does not show. It never shares a parent, process group, session or
    terminal with anything observed, so no later poll and no final inventory can link it. The attempt completes
    while the daemon still runs, and the result says containment is unverified. The timing is judged from the
    polls' own record; a trial that cannot be judged is set aside and a fresh one runs under a fresh MalaClaw
    home, at most TRIALS in all. Every trial's evidence is kept."""
    trials = fresh_trials(lambda k: proof.fresh(f"trial{k}"), detach_trial, TRIALS)
    observation = trials[-1]
    proof.record("missed_survivor", {**observation, "trials": [t["bracket"] for t in trials],
                                     "trial_evidence": trials})
    assert observation["bracket"] == "between", trials
    assert observation["alive_when_decided"], observation
    assert not observation["tracked"] and not observation["in_evidence"] and not observation["quarantined"]
    final = observation["collect"]
    assert final["result"] == "completed" and final["containment"] == "unverified", final
