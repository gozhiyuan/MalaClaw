"""Persistent quarantine of Orca attempts, and its settlement. Nothing here sends a signal.

A quarantined attempt keeps its phase (`quarantined`), so it holds its capacity slot, counts toward the
one-live-attempt limit and blocks resume of its run, across restarts. Its folder is never collected, reused or
validated.

Two classes:
- known survivor: an attempt-owned process was seen alive, or something held a handle into the attempt's
  folder. It is resolved when a fresh complete inventory, by every ownership signal, shows none.
- observation gap: something could not be observed or decided. When the gap itself is only that the
  end-of-attempt scan failed, that Orca could not confirm a stop, or that Orca lost the worker, a fresh complete
  inventory answers it. Any other gap (missing provenance, a missed poll, a failed scan during the attempt, a
  collision, a conflicting identity, an unresolved dispatch) means something may have run unobserved, so a later
  empty scan never clears it: it clears only with evidence that resolves the cause for this attempt (here, that
  the machine restarted after the quarantine was recorded), together with a fresh complete inventory.

Settlement also needs an operator approval reference from a channel workers cannot reach. The approval names the
attempt, the evidence digest and the current fence, and the command checks all three, so an approval for older
evidence or an older fence is refused. The record and the slot release happen in one transaction. Typing the
attempt id only confirms intent; it is not authentication. The settlement table is an application audit trail:
a process running as the same user can write to it.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import time
from pathlib import Path

from . import sweep
from .sweep import GAP, SURVIVOR

QUARANTINED = "quarantined"


class SettlementRefused(Exception):
    pass


def put(store, c, attempt_id: str, cls: str, reasons: list[str], evidence: dict) -> dict:
    """Quarantine an attempt inside transaction `c`. An existing open quarantine is merged: the class only ever
    moves from known survivor to observation gap, and reasons accumulate."""
    a = c.execute("SELECT run_id, fence, phase FROM attempts WHERE id=?", (attempt_id,)).fetchone()
    old = c.execute("SELECT * FROM quarantines WHERE attempt_id=? AND cleared_at IS NULL", (attempt_id,)).fetchone()
    if old is not None:
        cls = GAP if GAP in (cls, old["class"]) else SURVIVOR
        reasons = json.loads(old["reasons_json"]) + [r for r in reasons if r not in json.loads(old["reasons_json"])]
        evidence = {"previous": json.loads(old["evidence_json"]), **evidence}
    evidence = _without_pending({**evidence, "class": cls, "reasons": reasons})
    digest = sweep.evidence_digest(evidence)
    c.execute("INSERT OR REPLACE INTO quarantines VALUES(?,?,?,?,?,?,?,NULL)",
              (attempt_id, a["run_id"], cls, json.dumps(reasons), json.dumps(evidence, sort_keys=True), digest,
               old["created_at"] if old is not None else time.time()))
    store.set_attempt(c, attempt_id, phase=QUARANTINED, reason=f"quarantined_{cls}", outcome=QUARANTINED)
    sweep.close_in(c, attempt_id)
    r = c.execute("SELECT current_fence FROM runs WHERE id=?", (a["run_id"],)).fetchone()
    if a["fence"] == r["current_fence"]:
        store.set_run(c, a["run_id"], exec_status="blocked", reason="quarantined", next_action=(
            f"Attempt {attempt_id} is quarantined ({cls}; containment unverified). Nothing of it is collected. "
            f"See `malaclaw quarantine show {attempt_id}`; clearing it needs `malaclaw quarantine settle` with a "
            "fresh clean inventory and an operator approval."))
    return {"class": cls, "evidence_sha256": digest, "reasons": reasons}


def _without_pending(value):
    """Evidence as persisted: without any pre-reply buffer (what it held about processes never linked to the
    attempt), at any depth, including earlier evidence kept under `previous`."""
    if isinstance(value, dict):
        return {k: _without_pending(v) for k, v in value.items() if k != "pending"}
    if isinstance(value, list):
        return [_without_pending(v) for v in value]
    return value


def get(store, attempt_id: str) -> dict | None:
    with store.read() as c:
        r = c.execute("SELECT * FROM quarantines WHERE attempt_id=?", (attempt_id,)).fetchone()
        if r is None:
            return None
        fence = c.execute("SELECT current_fence FROM runs WHERE id=?", (r["run_id"],)).fetchone()[0]
    return {"attempt_id": r["attempt_id"], "run_id": r["run_id"], "class": r["class"],
            "reasons": json.loads(r["reasons_json"]), "evidence": json.loads(r["evidence_json"]),
            "evidence_sha256": r["evidence_sha256"], "created_at": r["created_at"], "cleared_at": r["cleared_at"],
            "fence": fence, "containment": "unverified"}


def active(store) -> list[dict]:
    with store.read() as c:
        ids = [r[0] for r in c.execute("SELECT attempt_id FROM quarantines WHERE cleared_at IS NULL "
                                       "ORDER BY created_at")]
    return [get(store, i) for i in ids]


def boot_time(run=subprocess.run, platform: str | None = None, proc_stat: Path = Path("/proc/stat")) -> float | None:
    """When this machine last started, or None when it cannot be read."""
    platform = platform or sys.platform
    try:
        if platform == "darwin":
            out = run(["sysctl", "-n", "kern.boottime"], capture_output=True, text=True, timeout=10)
            m = re.search(r"\bsec = (\d+)", out.stdout or "")
            return float(m.group(1)) if out.returncode == 0 and m else None
        if platform.startswith("linux"):
            m = re.search(r"^btime (\d+)$", proc_stat.read_text(), re.M)
            return float(m.group(1)) if m else None
    except (OSError, subprocess.TimeoutExpired):
        return None
    return None


# Gaps that a complete re-scan answers: the end-of-attempt scan itself failed, or Orca could not confirm a stop or
# lost the worker. The re-scan covers every signal (recorded identities, process groups, sessions, the terminal,
# the marker and open handles). Any other gap means something may have run unobserved and needs a restart (or a
# later execution-layer boundary).
RESCAN_RESOLVES = ("inventory_incomplete:", "handle_holder_unknown:", "stop_unconfirmed:", "worker_lost:",
                   "survivor:", "open handle:")


def _needs_restart(q: dict, recorded: list[str], booted_at) -> str:
    """The effective class, from every piece of gap evidence (the quarantine's reasons and the observation's recorded
    gaps), whatever class the quarantine was saved with. Raises SettlementRefused when a gap a re-scan cannot answer
    has no evidence resolving it (a machine restart after the quarantine was recorded)."""
    evidence = [*q["reasons"], *recorded]
    gap = q["class"] == GAP or bool(recorded) or any(not r.startswith(("survivor:", "open handle:")) for r in evidence)
    if not all(r.startswith(RESCAN_RESOLVES) for r in evidence):
        boot = booted_at()
        if boot is None:
            raise SettlementRefused("an observation gap needs evidence that resolves it, and the machine's boot "
                                    "time could not be read")
        if boot <= q["created_at"]:
            raise SettlementRefused("this observation gap means something may have run unobserved, so a later "
                                    "scan cannot clear it; it needs evidence that resolves its cause for this "
                                    "attempt, such as a machine restart after the quarantine was recorded")
    return GAP if gap else SURVIVOR


def settle(store, attempt_id: str, *, confirm: str, operator: str, approval_ref: str, evidence_sha256: str,
           fence: int, reason: str, scanner: sweep.Scanner | None = None, booted_at=boot_time) -> dict:
    """Record an approved settlement and release the slot, only after a fresh clean inventory. Raises
    SettlementRefused, leaving everything as it was, when any condition does not hold."""
    if confirm != attempt_id:
        raise SettlementRefused("the typed confirmation does not match the attempt id")
    if not approval_ref.strip() or not operator.strip() or not reason.strip():
        raise SettlementRefused("an operator, an approval reference and a reason are required")
    q = get(store, attempt_id)
    if q is None:
        raise SettlementRefused(f"attempt {attempt_id} is not quarantined")
    if q["cleared_at"] is not None:
        raise SettlementRefused(f"attempt {attempt_id} was already settled")
    if evidence_sha256 != q["evidence_sha256"]:
        raise SettlementRefused("stale approval: the quarantine evidence has changed since it was approved "
                                f"(current digest {q['evidence_sha256']})")
    if fence != q["fence"]:
        raise SettlementRefused(f"stale approval: the run's fence is {q['fence']}, the approval names {fence}")
    with store.read() as c:
        recorded, seen = sweep.gaps(c, attempt_id), sweep.version(c, attempt_id)
    _needs_restart(q, recorded, booted_at)  # early; decided again, authoritatively, in the transaction
    ev = q["evidence"]
    identities = dict(ev.get("tracked") or {})
    for s in ev.get("survivors", []):
        identities[str(s["pid"])] = s["start"]
    with store.read() as c:
        rec = sweep.Record.load(c, attempt_id)
        if sweep.version(c, attempt_id) != seen:
            raise SettlementRefused("stale inventory: the attempt's observation changed while settling")
    objects = {tuple(o) for o in rec.objects} if rec else set()
    if rec:
        identities.update(rec.tracked)
    folders = [Path(f) for f in ev.get("folders", [])]
    survivors, hits, gaps = sweep.scan_clean(scanner or sweep.default_scanner(), rec.root if rec else None,
                                             identities, objects, folders)
    inv = {"survivors": survivors, "handles": hits, "gaps": gaps, "scanned_at": time.time()}
    if survivors or hits or gaps:
        raise SettlementRefused(f"the fresh inventory is not clean: {json.dumps(inv, default=str)[:600]}")
    inv_sha = sweep.evidence_digest(inv)
    with store.tx() as c:
        cur = c.execute("SELECT * FROM quarantines WHERE attempt_id=?", (attempt_id,)).fetchone()
        a = c.execute("SELECT run_id, fence FROM attempts WHERE id=?", (attempt_id,)).fetchone()
        run_fence = c.execute("SELECT current_fence FROM runs WHERE id=?", (a["run_id"],)).fetchone()[0]
        if cur["cleared_at"] is not None:
            raise SettlementRefused(f"attempt {attempt_id} was already settled")
        if cur["evidence_sha256"] != evidence_sha256 or run_fence != fence:
            raise SettlementRefused("stale approval: the quarantine changed while the inventory was taken")
        if sweep.version(c, attempt_id) != seen:
            raise SettlementRefused("stale inventory: the attempt's observation changed while the inventory was "
                                    "taken; approve and settle again")
        cls = _needs_restart({**q, "reasons": json.loads(cur["reasons_json"])}, sweep.gaps(c, attempt_id),
                             booted_at)
        now = time.time()
        c.execute("INSERT INTO settlements(attempt_id, operator, approval_ref, reason, class, evidence_sha256,"
                  " inventory_sha256, fence, at) VALUES(?,?,?,?,?,?,?,?,?)",
                  (attempt_id, operator, approval_ref, reason, cls, evidence_sha256, inv_sha, fence, now))
        c.execute("UPDATE quarantines SET cleared_at=? WHERE attempt_id=?", (now, attempt_id))
        store.set_attempt(c, attempt_id, phase="ended", outcome="quarantine_settled", reason="quarantine_settled",
                          ended_at=now, disposition_by=operator, disposition_at=now)
        if a["fence"] == run_fence:
            store.set_run(c, a["run_id"], exec_status="interrupted", reason="quarantine_settled", next_action=(
                f"The quarantine of attempt {attempt_id} was settled (no survivor observed; containment "
                f"unverified). To continue, `malaclaw orca start --resume {a['run_id']}`; it gets a new folder."))
    return {"result": "settled", "attempt": attempt_id, "class": cls, "evidence_sha256": evidence_sha256,
            "inventory_sha256": inv_sha, "fence": fence, "containment": "unverified"}


def settlements(store, attempt_id: str | None = None) -> list[dict]:
    with store.read() as c:
        q = "SELECT * FROM settlements" + (" WHERE attempt_id=?" if attempt_id else "") + " ORDER BY id"
        return [dict(r) for r in c.execute(q, (attempt_id,) if attempt_id else ())]
