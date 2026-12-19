"""What the observer can and cannot see on the real machine, against the isolated runtime, with fake agents only.

An inventory the real scanner cannot complete is an observation gap and a quarantine. A survivor built to fall
between two polls, as a daemon whose environment macOS hides, is not seen at all: the attempt completes, and its
result still says containment is unverified, because that is all the observer can claim.
"""
import json
import time
from pathlib import Path

from conftest import wait_until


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


def test_a_survivor_that_detaches_between_polls_is_missed_and_containment_stays_unverified(proof):
    """The observational limit, built on purpose. Right after a poll the agent starts a daemon: new session,
    second fork, the middle process gone, no terminal, no open file in the attempt folder, and /bin/sh, whose
    environment (and so its marker) macOS does not show. It never shares a parent, process group, session or
    terminal with anything observed, so no later poll and no final inventory can link it. The attempt completes
    while the daemon still runs, and the result says containment is unverified."""
    pf, go = proof.pidfile("missed"), proof.tmp / "detach.go"
    res = proof.start(proof.job({"files": {"bundle/s.txt": "ok"}, "pidfile": str(pf), "detach_on": str(go)},
                                name="missed"))
    run = res["run"]
    assert res["result"] == "running", res
    assert wait_until(lambda: "agent" in proof.pids(pf), 90)
    assert wait_until(lambda: json.loads((proof.observation(run) or {}).get("root_json") or "{}").get("roots"), 60)
    before = proof.observation(run)["polls"]
    assert wait_until(lambda: proof.observation(run)["polls"] > before, 10, every=0.005)
    polled = proof.observation(run)
    go.write_text("")  # the agent forks within milliseconds; the next poll is about a second away
    assert wait_until(lambda: "detached" in proof.pids(pf), 30)
    pid = proof.pids(pf)["detached"]
    after_poll = float(Path(str(go) + ".at").read_text()) - polled["last_poll_at"]
    time.sleep(3)  # several more polls while it runs
    final = proof.collect_until(run)
    alive = proof.survivors({"detached": pid})
    rec = proof.observation(run)
    tracked = json.loads(rec["tracked_json"])
    q = proof.quarantine_row(run)
    observation = {"detached_after_poll_s": round(after_poll, 3), "polls": rec["polls"],
                   "alive_when_decided": "detached" in alive, "tracked": str(pid) in tracked,
                   "in_evidence": bool(q) and pid in {s["pid"] for s in json.loads(q["evidence_json"])["survivors"]},
                   "quarantined": q is not None, "gaps": json.loads(rec["gaps_json"]), "collect": final}
    proof.record("missed_survivor", observation)
    assert 0 <= after_poll < 0.5, observation  # between two polls by construction
    assert observation["alive_when_decided"], observation
    assert not observation["tracked"] and not observation["in_evidence"] and not observation["quarantined"]
    assert final["result"] == "completed" and final["containment"] == "unverified", final
