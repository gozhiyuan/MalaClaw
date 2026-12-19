"""Launch provenance and attempt ownership against the isolated runtime, with fake agents only.

Which Orca variables a terminal worker's processes carry (names only), whether another process of the same user
can read them, whether the marker equals the dispatch's terminal handle, and which ownership signal (parent chain,
terminal, process group, session, marker) links each kind of descendant. An unrelated sentinel must never be
counted, and it must never be signalled: it runs until its lease is deleted and then exits with status 0.
Values are compared in memory and never written to evidence, output or assertion messages.
"""
import json
import os
import re
import subprocess
import sys
import time

from conftest import wait_until

from malaclaw import sweep

KINDS = ["child", "bg", "nohup", "setsid", "doublefork"]
NAME = re.compile(r"(?:^| )(ORCA_[A-Z0-9_]+)=")


def orca_names(pid: int) -> tuple[bool, list[str]]:
    """(environment visible to another process, the ORCA_* variable names in it). The text is dropped here."""
    p = subprocess.run(["ps", "-E", "-ww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True)
    text = p.stdout
    visible = bool(re.search(r"(?:^| )PATH=", text))
    names = sorted(set(NAME.findall(text)))
    del text
    return visible, names


def signals(p: sweep.Proc, rec: dict) -> list[str]:
    root = json.loads(rec["root_json"])
    tracked = json.loads(rec["tracked_json"])
    out = []
    if tracked.get(str(p.pid)) == p.start:
        out.append("recorded")
    if p.pgid in root["pgids"]:
        out.append("process_group")
    if p.sid in root["sids"]:
        out.append("session")
    if root["tty"] and p.tty == root["tty"] and p.started >= int(root["began_at"]):
        out.append("terminal")
    return out


def test_ownership_signals_by_kind_and_the_sentinel_is_never_counted(proof):
    pf = proof.pidfile("prov")
    res = proof.start(proof.job({"files": {"bundle/s.txt": "ok"}, "spawn": KINDS, "pidfile": str(pf),
                                 "finish": "hang"}, name="prov"))
    run, dispatch = res["run"], res.get("dispatch")
    assert dispatch, res
    assert wait_until(lambda: pf.exists() and all(k in proof.pids(pf) for k in ["agent", *KINDS]), 90)
    pids = proof.pids(pf)

    # An unrelated process of the same user, started after the attempt, without any Orca variable. It leaves by
    # itself once its lease is deleted; nothing signals it.
    lease = proof.tmp / "sentinel.lease"
    lease.write_text("")
    clean = {k: v for k, v in os.environ.items() if not k.startswith("ORCA_")}
    sentinel = subprocess.Popen([sys.executable, "-c", "import os, sys, time\n"
                                 "while os.path.exists(sys.argv[1]): time.sleep(0.2)", str(lease)],
                                env=clean, start_new_session=True)
    pids["sentinel"] = sentinel.pid
    try:
        time.sleep(4)  # several 1-second polls by the watcher
        rec = proof.observation(run)
        root = json.loads(rec["root_json"])
        scanner = sweep.SystemScanner()
        table = scanner.processes()
        show = proof.show(dispatch, full=True)["result"]
        handle = (show.get("terminal") or {}).get("handle")
        rows = {}
        for kind, pid in {**pids, "shell": table[pids["agent"]].ppid}.items():
            p = table.get(pid)
            visible, names = orca_names(pid)
            read = scanner.marker(pid)
            rows[kind] = {"alive": p is not None, "env_visible": visible, "orca_names": names,
                          "marker_readable": read.readable,
                          "marker_equals_dispatch_handle": read.value is not None and read.value == handle,
                          "signals": signals(p, rec) if p else []}
        observation = {"root_found": str(pids["agent"]) in root["roots"],
                       "receipt_terminal_equals_recorded": root["terminal"] == handle,
                       "root_has_terminal": bool(root["tty"]), "processes": rows,
                       "gaps": json.loads(rec["gaps_json"]), "polls": rec["polls"]}
        stop = proof.cancel(run)
        q = proof.quarantine_row(run)
        caught = {s["pid"] for s in json.loads(q["evidence_json"])["survivors"]} if q else set()
        alive = proof.survivors({k: v for k, v in pids.items() if k != "sentinel"})
        observation.update(cancel=stop, survivors_by_kind={k: ("caught" if v in caught else "escaped")
                                                           for k, v in alive.items()},
                           sentinel_counted=sentinel.pid in caught or str(sentinel.pid) in json.loads(
                               proof.observation(run)["tracked_json"]))
    finally:
        # The sentinel leaves by itself once its lease is gone, with exit status 0. A signal would show as a
        # negative return code, and an earlier exit as a process that was gone before its lease was deleted.
        sentinel_alive = sentinel.poll() is None
        lease.unlink(missing_ok=True)
        sentinel_rc = sentinel.wait(timeout=10)
    observation["sentinel_exit"] = {"alive_until_its_lease_was_deleted": sentinel_alive, "returncode": sentinel_rc,
                                    "signalled": sentinel_rc < 0}
    proof.record("provenance", observation)
    assert sentinel_alive and sentinel_rc == 0, observation["sentinel_exit"]
    assert observation["root_found"] and observation["receipt_terminal_equals_recorded"], observation
    assert observation["root_has_terminal"] and rows["agent"]["marker_equals_dispatch_handle"]
    assert not observation["gaps"], observation["gaps"]
    assert not observation["sentinel_counted"] and not rows["sentinel"]["signals"]
    assert not rows["sentinel"]["marker_equals_dispatch_handle"]
    for kind in ("child", "bg", "nohup"):
        assert rows[kind]["signals"], (kind, rows[kind])
    assert stop == "quarantined" and all(observation["survivors_by_kind"][k] == "caught"
                                         for k in ("bg", "nohup") if k in observation["survivors_by_kind"])
