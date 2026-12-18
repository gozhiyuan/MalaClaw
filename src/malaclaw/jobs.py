"""Job definitions and lifecycle: admission, submit, status, cancel, resume, reconcile."""

from __future__ import annotations

import dataclasses
import hashlib
import json
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import artifacts
from .adapters import get_adapter
from .home import Home
from .store import Store, new_id


@dataclass
class Limits:
    wall_seconds: int = 2400
    snapshot_interval: float = 30.0
    stable_seconds: float = 5.0


@dataclass
class WorkspacePlan:
    readonly: dict[str, str] = field(default_factory=dict)   # dest relpath -> source file/dir, made read-only
    seed_out: dict[str, str] = field(default_factory=dict)   # dest relpath under out/ -> source file/dir
    files: dict[str, str] = field(default_factory=dict)      # dest relpath -> literal text


@dataclass
class JobSpec:
    app: str
    job_type: str
    version: str
    inputs: dict[str, str]
    adapter: str
    prompt: str
    workspace: WorkspacePlan
    outputs: list[str]
    adapter_options: dict = field(default_factory=dict)
    model: str | None = None
    validator: str | None = None        # "module:function" -> fn(out_dir: Path) -> Validation
    limits: Limits = field(default_factory=Limits)
    budget_id: str | None = None
    reuse: bool = True

    def to_json(self) -> str:
        return json.dumps(dataclasses.asdict(self), sort_keys=True)

    @classmethod
    def from_json(cls, text: str) -> "JobSpec":
        d = json.loads(text)
        d["workspace"] = WorkspacePlan(**d["workspace"])
        d["limits"] = Limits(**d["limits"])
        return cls(**d)

    def spec_hash(self) -> str:
        d = dataclasses.asdict(self)
        d.pop("budget_id")
        return hashlib.sha256(json.dumps(d, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    def input_hash(self) -> str:
        return hashlib.sha256(json.dumps(self.inputs, sort_keys=True).encode()).hexdigest()

    def make_adapter(self):
        opts = dict(self.adapter_options)
        if self.model is not None:
            opts["model"] = self.model
        return get_adapter(self.adapter, opts)


@dataclass
class Validation:
    ok: bool
    problems: list[str] = field(default_factory=list)
    partial: bool = False


@dataclass
class Admission:
    run_id: str
    attempt_id: str | None
    exec_status: str
    reason: str | None
    reused: bool = False


class AlreadyActive(Exception):
    pass


class NotResumable(Exception):
    pass


# (exec_status, reason) pairs from which an explicit resume may start a new attempt; None = any reason.
RESUMABLE = {("interrupted", None), ("failed", None), ("blocked", "provider_quota"), ("blocked", "provider_auth"),
             ("blocked", "unknown_usage"), ("blocked", "adapter_unqualified"), ("blocked", "budget_exhausted"),
             ("queued", None)}

NEXT_ACTIONS = {
    "capacity": "Wait for a running job to finish, then run `malaclaw resume {run}`.",
    "budget_serialised": "Another job in this budget is running; resume after it ends.",
    "budget_exhausted": "The budget's {detail} is exhausted. Create a new budget explicitly and resume with it.",
    "unknown_usage": "Attempts {ids} have unknown usage. Inspect them, then `malaclaw accept-usage <attempt> --by NAME`.",
    "adapter_unqualified": "Run `malaclaw qualify --live` for this adapter configuration ({why}).",
}


def is_resumable(run: dict) -> bool:
    return (run["exec_status"], None) in RESUMABLE or (run["exec_status"], run["reason"]) in RESUMABLE


def qualification_ok(home: Home, adapter) -> tuple[bool, str | None]:
    if not adapter.requires_qualification:
        return True, None
    from . import qualify

    return qualify.check(home, adapter)


def _budget_state(c, budget_id: str) -> dict:
    """Aggregate by the budget recorded on each attempt at admission (immutable ownership).

    Attempts from before per-attempt ownership existed (budget_id NULL) are counted conservatively
    against their run's current budget and reported as `unattributed`.
    """
    b = c.execute("SELECT * FROM budgets WHERE id=?", (budget_id,)).fetchone()
    q = ("SELECT a.* FROM attempts a JOIN runs r ON r.id=a.run_id WHERE a.budget_id=? "
         "OR (a.budget_id IS NULL AND r.budget_id=?)")
    atts = [dict(r) for r in c.execute(q, (budget_id, budget_id))]
    ids = [a["id"] for a in atts]
    marks = ",".join("?" * len(ids)) or "NULL"
    unknown_usage = {r["attempt_id"] for r in c.execute(
        f"SELECT attempt_id FROM usage WHERE known=0 AND attempt_id IN ({marks})", ids)}
    tokens = c.execute(f"SELECT COALESCE(SUM(value),0) FROM usage WHERE kind IN ('input_tokens','output_tokens') "
                       f"AND attempt_id IN ({marks})", ids).fetchone()[0]
    active = c.execute(f"SELECT COALESCE(SUM(value),0) FROM usage WHERE kind='active_seconds' "
                       f"AND attempt_id IN ({marks})", ids).fetchone()[0]
    uncertain = [a["id"] for a in atts if a["phase"] == "ended" and
                 (a["dispatch"] == "uncertain" or a["id"] in unknown_usage)]
    return {
        "budget": dict(b),
        "unknown": [i for i in uncertain if next(a for a in atts if a["id"] == i)["usage_disposition"] is None],
        "unknown_total": uncertain,
        "charge": sum(1 for a in atts if a["dispatch"] != "known_not_dispatched"),
        "live": [a["id"] for a in atts if a["phase"] != "ended"],
        "tokens": tokens,
        "active_seconds": active,
        "unattributed": sum(1 for a in atts if a["budget_id"] is None),
    }


def _hold(store, c, run_id, status, reason, **fmt) -> None:
    store.set_run(c, run_id, exec_status=status, reason=reason,
                  next_action=NEXT_ACTIONS.get(reason, "").format(run=run_id, **fmt))


_KEEP = object()


def admit(store: Store, home: Home, spec: JobSpec, run_id: str | None = None, now=time.time,
          budget_id=_KEEP) -> Admission:
    """Admit a new run, or (with run_id) a resume. `budget_id` selects a different budget for this and
    future admissions of the run; it is applied only once the run is known to be eligible."""
    adapter = spec.make_adapter()
    with store.tx() as c:
        if run_id is None and spec.reuse:
            for row in c.execute("SELECT id FROM runs WHERE job_type=? AND input_hash=? AND spec_hash=? "
                                 "AND exec_status='completed' ORDER BY created_at DESC",
                                 (spec.job_type, spec.input_hash(), spec.spec_hash())).fetchall():
                sha = c.execute("SELECT sha256 FROM artifacts WHERE run_id=? AND kind='complete' "
                                f"AND {artifacts.ELIGIBLE} ORDER BY created_at DESC LIMIT 1",
                                (row["id"],)).fetchone()
                if sha and artifacts.verify(home, sha["sha256"]):
                    return Admission(row["id"], None, "completed", "reused", True)
        t = now()
        if run_id is None:
            run_id = new_id("run")
            c.execute("INSERT INTO runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status, budget_id,"
                      " created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                      (run_id, spec.app, spec.job_type, spec.input_hash(), spec.spec_hash(), spec.to_json(),
                       "queued", spec.budget_id, t, t))
        else:
            run = c.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
            if run is None:
                raise NotResumable(f"no such run {run_id}")
            live = c.execute("SELECT id FROM attempts WHERE run_id=? AND phase!='ended'", (run_id,)).fetchone()
            if live:
                raise AlreadyActive(live["id"])
            if not is_resumable(dict(run)):
                raise NotResumable(f"run {run_id} is {run['exec_status']}/{run['reason']}")
            if budget_id is not _KEEP and budget_id != run["budget_id"]:
                spec.budget_id = budget_id
                store.set_run(c, run_id, budget_id=budget_id, spec_json=spec.to_json())
            else:
                spec.budget_id = run["budget_id"]
        n_live = c.execute("SELECT COUNT(*) FROM attempts WHERE phase!='ended'").fetchone()[0]
        if n_live >= home.max_workers():
            _hold(store, c, run_id, "queued", "capacity")
            return Admission(run_id, None, "queued", "capacity")
        wall_cap = None
        if spec.budget_id:
            st = _budget_state(c, spec.budget_id)
            b = st["budget"]
            if st["unknown"]:
                _hold(store, c, run_id, "blocked", "unknown_usage", ids=", ".join(st["unknown"]))
                return Admission(run_id, None, "blocked", "unknown_usage")
            if b["invocation_limit"] is not None and st["charge"] >= b["invocation_limit"]:
                _hold(store, c, run_id, "blocked", "budget_exhausted", detail="invocation limit")
                return Admission(run_id, None, "blocked", "budget_exhausted")
            if b["token_limit"] is not None:
                if st["live"]:
                    _hold(store, c, run_id, "queued", "budget_serialised")
                    return Admission(run_id, None, "queued", "budget_serialised")
                if st["tokens"] >= b["token_limit"]:
                    _hold(store, c, run_id, "blocked", "budget_exhausted", detail="token limit (soft: one "
                          "in-flight invocation may overshoot)")
                    return Admission(run_id, None, "blocked", "budget_exhausted")
            if b["wall_seconds_limit"] is not None:
                # Cumulative active time: attempts sharing a wall budget run one at a time, so no two
                # admissions can be granted the same remaining allowance.
                if st["live"]:
                    _hold(store, c, run_id, "queued", "budget_serialised")
                    return Admission(run_id, None, "queued", "budget_serialised")
                remaining = b["wall_seconds_limit"] - st["active_seconds"]
                if remaining <= 0:
                    _hold(store, c, run_id, "blocked", "budget_exhausted", detail="wall-time limit")
                    return Admission(run_id, None, "blocked", "budget_exhausted")
                wall_cap = remaining
        ok, why = qualification_ok(home, adapter)
        if not ok:
            _hold(store, c, run_id, "blocked", "adapter_unqualified", why=why)
            return Admission(run_id, None, "blocked", "adapter_unqualified")
        run = c.execute("SELECT current_fence FROM runs WHERE id=?", (run_id,)).fetchone()
        fence = run["current_fence"] + 1
        seq = c.execute("SELECT COUNT(*) FROM attempts WHERE run_id=?", (run_id,)).fetchone()[0] + 1
        attempt_id = new_id("att")
        c.execute("INSERT INTO attempts(id, run_id, seq, fence, phase, dispatch, deadline_at, adapter_id,"
                  " adapter_config_sha, reserved_at, updated_at, budget_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                  (attempt_id, run_id, seq, fence, "reserved", "none",
                   t + min(spec.limits.wall_seconds, wall_cap if wall_cap is not None else spec.limits.wall_seconds),
                   adapter.id, adapter.config_sha(), t, t, spec.budget_id))
        store.set_run(c, run_id, current_fence=fence, exec_status="running", reason=None, next_action=None)
        return Admission(run_id, attempt_id, "running", None)


def accept_usage(store: Store, attempt_id: str, by: str) -> None:
    with store.tx() as c:
        store.set_attempt(c, attempt_id, usage_disposition="accepted_unknown", disposition_by=by,
                          disposition_at=time.time())


# -- launching ----------------------------------------------------------------

HANDSHAKE_WAIT = 15.0
GUARD_FILE = "guard.json"
DIAGNOSTICS = "diagnostics.json"


def _copy_in(src: Path, dest: Path) -> None:
    import shutil

    dest.parent.mkdir(parents=True, exist_ok=True)
    if src.is_dir():
        shutil.copytree(src, dest, symlinks=False)
    else:
        shutil.copy2(src, dest)


def _make_readonly(path: Path) -> None:
    import os

    if path.is_file():
        os.chmod(path, 0o444)
        return
    for dirpath, dirs, files in os.walk(path, topdown=False):
        for f in files:
            os.chmod(Path(dirpath) / f, 0o444)
        os.chmod(dirpath, 0o555)


def guarded_paths(spec: JobSpec) -> list[str]:
    return sorted([*spec.workspace.readonly, *spec.workspace.files])


def guard_manifest(workdir: Path, spec: JobSpec) -> dict[str, str]:
    out: dict[str, str] = {}
    for rel in guarded_paths(spec):
        p = workdir / rel
        if p.is_dir():
            out.update({f"{rel}/{k}": v for k, v in artifacts.manifest_for(p).items()})
        elif p.exists():
            out[rel] = artifacts._file_sha(p)
        else:
            out[rel] = "missing"
    return out


def prepare_workdir(home: Home, attempt_id: str, spec: JobSpec, extra_files: dict[str, str] | None = None,
                    seed_dir: Path | None = None, workdir: Path | None = None) -> Path:
    import os
    import shutil

    wd = workdir or home.attempts / attempt_id
    (wd / "out").mkdir(parents=True)
    if seed_dir is not None:
        shutil.copytree(seed_dir, wd / "out", dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns(artifacts.MANIFEST))
    for rel, src in spec.workspace.readonly.items():
        _copy_in(Path(src), wd / rel)
    if seed_dir is None:
        # The original seed applies to a first attempt only; a saved snapshot is authoritative,
        # including files it intentionally deleted.
        for rel, src in spec.workspace.seed_out.items():
            _copy_in(Path(src), wd / "out" / rel)
    # Seeds often come from read-only artifacts; the worker must be able to edit its own output.
    for dirpath, dirs, files in os.walk(wd / "out"):
        os.chmod(dirpath, 0o755)
        for f in files:
            os.chmod(Path(dirpath) / f, 0o644)
    for rel, text in {**spec.workspace.files, **(extra_files or {})}.items():
        (wd / rel).parent.mkdir(parents=True, exist_ok=True)
        (wd / rel).write_text(text)
    for rel in [*spec.workspace.readonly, *spec.workspace.files, *(extra_files or {})]:
        _make_readonly(wd / rel)
    (wd / GUARD_FILE).write_text(json.dumps(guard_manifest(wd, spec)))
    return wd


def _spawn_refused(store: Store, attempt_id: str, run_id: str, why: str) -> None:
    with store.tx() as c:
        store.set_attempt(c, attempt_id, phase="ended", dispatch="known_not_dispatched", outcome="spawn_refused",
                          reason=why, ended_at=time.time())
        store.set_run(c, run_id, exec_status="failed", reason="spawn_refused",
                      next_action=f"The worker could not be started ({why}). Fix the cause, then resume.")


def launch(store: Store, home: Home, attempt_id: str, spec: JobSpec,
           extra_files: dict[str, str] | None = None, seed_dir: Path | None = None) -> None:
    import os
    import subprocess
    import sys
    import threading

    att = store.get_attempt(attempt_id)
    try:
        wd = prepare_workdir(home, attempt_id, spec, extra_files, seed_dir)
    except (OSError, ValueError) as e:
        with store.tx() as c:
            store.add_usage(c, attempt_id, "invocations", 0, True)
            store.set_attempt(c, attempt_id, phase="ended", dispatch="known_not_dispatched",
                              outcome="preparation_failed", reason=str(e)[:500], ended_at=time.time())
            store.set_run(c, att["run_id"], exec_status="failed", reason="preparation_failed",
                          next_action=f"The workspace could not be prepared ({e}); nothing ran. Fix it, then resume.")
        return
    with store.tx() as c:
        store.set_attempt(c, attempt_id, workdir=str(wd))
    env = {**os.environ, "MALACLAW_HOME": str(home.root)}
    try:
        with open(wd / "supervisor.log", "ab") as log:
            p = subprocess.Popen([sys.executable, "-m", "malaclaw.supervise", attempt_id], env=env,
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True,
                                 close_fds=True)
    except OSError as e:
        _spawn_refused(store, attempt_id, att["run_id"], f"supervisor: {e}")
        return
    threading.Thread(target=p.wait, daemon=True).start()  # reap without blocking
    deadline = time.time() + HANDSHAKE_WAIT
    while time.time() < deadline:
        if store.get_attempt(attempt_id)["phase"] != "reserved":
            return
        time.sleep(0.05)


def submit(spec: JobSpec, home: Home | None = None, wait: bool = False, timeout: float | None = None,
           extra_files: dict[str, str] | None = None) -> Admission:
    from .home import get_home

    home = (home or get_home()).ensure()
    store = Store(home)
    adm = admit(store, home, spec)
    if adm.attempt_id:
        launch(store, home, adm.attempt_id, spec, extra_files)
        if wait:
            wait_run(store, adm.run_id, timeout=timeout)
    return adm


def wait_run(store: Store, run_id: str, timeout: float | None = None, poll: float = 0.2) -> dict:
    deadline = None if timeout is None else time.time() + timeout
    while True:
        run = store.get_run(run_id)
        if store.live_attempt(run_id) is None and run["exec_status"] != "running":
            return run
        if deadline is not None and time.time() > deadline:
            return run
        time.sleep(poll)


def load_validator(path: str):
    import importlib

    mod, _, fn = path.partition(":")
    return getattr(importlib.import_module(mod), fn)


def status(store: Store, home: Home, run_id: str) -> dict:
    run = store.get_run(run_id)
    if run is None:
        raise KeyError(run_id)
    if run["exec_status"] == "completed":
        sha = artifacts.latest(store, run_id, ("complete",))
        if sha is None or not artifacts.verify(home, sha):
            with store.tx() as c:
                store.set_run(c, run_id, exec_status="blocked", reason="artifact_corrupt",
                              next_action=f"Artifact {sha} is missing or fails its hash check; inspect it.")
            run = store.get_run(run_id)
    atts = store.attempts_for(run_id)
    diagnostics = None
    for a in reversed(atts):
        if a["workdir"] and (Path(a["workdir"]) / DIAGNOSTICS).exists():
            diagnostics = json.loads((Path(a["workdir"]) / DIAGNOSTICS).read_text())
            break
    with store.read() as c:
        arts = [dict(r) for r in c.execute(
            "SELECT sha256, kind, attempt_id, created_at, attempt_id IN (SELECT attempt_id FROM quarantines) "
            "AS from_quarantined FROM artifacts WHERE run_id=? ORDER BY created_at", (run_id,))]
        for r in arts:
            r["from_quarantined"] = bool(r["from_quarantined"])
    extra = {"containment": "unverified"} if any(a["backend"] == "orca" for a in atts) else {}
    return {
        **extra,
        "run": {k: run[k] for k in ("id", "app", "job_type", "exec_status", "artifact_status", "reason",
                                    "next_action", "budget_id", "created_at", "updated_at")},
        "attempts": [{k: a[k] for k in ("id", "seq", "phase", "dispatch", "outcome", "reason", "session_id",
                                        "usage_disposition", "started_at", "ended_at")} for a in atts],
        "usage": store.usage_for_run(run_id),
        "artifacts": arts,
        "diagnostics": diagnostics,
    }


# -- reconcile / cancel / resume -------------------------------------------------

RESERVED_GRACE = 60.0
UNKNOWN_ROWS = [("invocations", 1, True), ("input_tokens", 0, False), ("output_tokens", 0, False)]
NOT_DISPATCHED_ROWS = [("invocations", 0, True)]


def _events_usage(spec: JobSpec, workdir: str | None):
    if not workdir:
        return UNKNOWN_ROWS, None
    # The adapter marks totals unknown when no final result event was recorded.
    report = spec.make_adapter().parse_events(Path(workdir) / "events.jsonl")
    return report.as_usage_rows(), report.session_id


def _launched(a: dict) -> bool:
    from .supervise import launch_marker

    if not a["workdir"]:
        return True  # no launch record at all: assume the worker may have run
    m = launch_marker(Path(a["workdir"]))
    return m is not None and m.get("status") != "exec_failed"


def _close_attempt(store: Store, a: dict, outcome: str, run_status: str, reason: str, nxt: str,
                   launched: bool | None = None) -> None:
    """End an attempt whose worker is known to be stopped, deciding dispatch from the launch marker."""
    run = store.get_run(a["run_id"])
    spec = JobSpec.from_json(run["spec_json"])
    if launched if launched is not None else _launched(a):
        rows, sid, dispatch = *_events_usage(spec, a["workdir"]), "dispatched"
        # The supervisor that would have measured active time is gone: charge elapsed time as unknown.
        rows = [r for r in rows if r[0] != "active_seconds"] + [
            ("active_seconds", int(time.time() - (a["started_at"] or a["reserved_at"])), False)]
    else:
        rows, sid, dispatch = NOT_DISPATCHED_ROWS, None, "known_not_dispatched"
    with store.tx() as c:
        cur = c.execute("SELECT phase, fence FROM attempts WHERE id=?", (a["id"],)).fetchone()
        if cur["phase"] == "ended":
            return
        for kind, value, known in rows:
            store.add_usage(c, a["id"], kind, value, known)
        fields = dict(phase="ended", outcome=outcome, reason=reason, dispatch=dispatch, ended_at=time.time())
        if sid:
            fields["session_id"] = sid
        store.set_attempt(c, a["id"], **fields)
        r = c.execute("SELECT current_fence FROM runs WHERE id=?", (a["run_id"],)).fetchone()
        if cur["fence"] == r["current_fence"]:
            store.set_run(c, a["run_id"], exec_status=run_status, reason=reason, next_action=nxt)


def _mark_uncertain(store: Store, a: dict) -> None:
    with store.tx() as c:
        store.set_attempt(c, a["id"], phase="uncertain", reason="worker_uncertain")
        store.set_run(c, a["run_id"], exec_status="interrupted", reason="worker_uncertain",
                      next_action=f"A worker of attempt {a['id']} may still be running and could not be stopped. "
                                  f"Stop it, then `malaclaw settle {a['id']} --by NAME`. Accepting usage does "
                                  "not settle a worker.")


def reconcile(store: Store, home: Home, now=time.time) -> list[str]:
    from . import procs

    touched: list[str] = []
    with store.read() as c:
        live = [dict(r) for r in c.execute("SELECT * FROM attempts WHERE phase NOT IN ('ended','uncertain') "
                                           "AND backend IS NOT 'orca'")]  # Orca attempts reconcile by dispatch
    for a in live:
        if a["phase"] == "reserved":
            if now() - a["reserved_at"] < RESERVED_GRACE:
                continue
            with store.tx() as c:
                cur = c.execute("SELECT phase, fence FROM attempts WHERE id=?", (a["id"],)).fetchone()
                if cur["phase"] != "reserved":
                    continue
                store.set_attempt(c, a["id"], phase="ended", dispatch="known_not_dispatched", outcome="spawn_lost",
                                  ended_at=now())
                r = c.execute("SELECT current_fence FROM runs WHERE id=?", (a["run_id"],)).fetchone()
                if cur["fence"] == r["current_fence"]:
                    store.set_run(c, a["run_id"], exec_status="interrupted", reason="spawn_lost",
                                  next_action="The supervisor never started. Resume to try again.")
            touched.append(a["id"])
            continue
        if procs.alive(a["sup_pid"], a["sup_start"]):
            continue
        if a["phase"] == "starting":
            # No "go" is ever sent before registration, so nothing can have been dispatched.
            _close_attempt(store, a, "spawn_lost", "interrupted", "spawn_lost",
                           "The supervisor died before starting the worker; nothing ran. Resume to try again.",
                           launched=False)
        elif not procs.stop_worker(a["worker_pgid"], a["worker_pid"], a["worker_start"]):
            _mark_uncertain(store, a)
        else:
            _close_attempt(store, a, "lost", "interrupted", "worker_lost",
                           "The supervisor died; the worker was stopped. Partial files may exist; resume to continue.")
        touched.append(a["id"])
    return touched


def cancel(store: Store, home: Home, run_id: str, wait: float = 15.0) -> str:
    from . import procs

    a = store.live_attempt(run_id)
    if a is None:
        with store.tx() as c:
            run = c.execute("SELECT exec_status FROM runs WHERE id=?", (run_id,)).fetchone()
            if run and run["exec_status"] in ("queued", "blocked", "interrupted", "failed"):
                store.set_run(c, run_id, exec_status="cancelled", reason="cancelled",
                              next_action="Cancelled before running.")
                return "cancelled"
        return "nothing_to_cancel"
    if a["phase"] == "uncertain":
        return "uncertain"
    with store.tx() as c:
        store.set_attempt(c, a["id"], cancel_requested=1)
    if procs.alive(a["sup_pid"], a["sup_start"]):
        deadline = time.time() + wait
        while time.time() < deadline:
            if store.get_attempt(a["id"])["phase"] == "ended":
                return "cancelled"
            time.sleep(0.1)
        return "cancel_requested"
    if a["phase"] in ("reserved", "starting"):
        _close_attempt(store, a, "cancelled", "cancelled", "cancelled", "Cancelled before the worker started.",
                       launched=False)
        return "cancelled"
    if not procs.stop_worker(a["worker_pgid"], a["worker_pid"], a["worker_start"]):
        _mark_uncertain(store, a)
        return "uncertain"
    _close_attempt(store, a, "cancelled", "cancelled", "cancelled", "Cancelled.")
    return "cancelled"


def settle(store: Store, home: Home, attempt_id: str, by: str) -> str:
    """Explicitly settle an uncertain worker after confirming nothing of it is still running."""
    from . import procs

    a = store.get_attempt(attempt_id)
    if a is None:
        raise KeyError(attempt_id)
    if a["phase"] == "ended":
        return "already_settled"
    if a["phase"] != "uncertain":
        return "not_uncertain"
    if not procs.stop_worker(a["worker_pgid"], a["worker_pid"], a["worker_start"]):
        return "still_running"
    with store.tx() as c:
        cur = c.execute("SELECT phase FROM attempts WHERE id=?", (attempt_id,)).fetchone()
        if cur["phase"] != "uncertain":
            return "already_settled"
        store.add_usage(c, attempt_id, "invocations", 1, True)
        store.add_usage(c, attempt_id, "input_tokens", 0, False)
        store.add_usage(c, attempt_id, "active_seconds",
                        int(time.time() - (a["started_at"] or a["reserved_at"])), False)
        store.set_attempt(c, attempt_id, phase="ended", outcome="settled", reason="worker_settled",
                          ended_at=time.time(), disposition_by=by)
        store.set_run(c, a["run_id"], exec_status="interrupted", reason="worker_settled",
                      next_action="The uncertain worker was settled. Resume explicitly to continue.")
    return "settled"


def resume(store: Store, home: Home, run_id: str, continuation_note: str | None = None,
           budget_id: str | None = None, wait: bool = False, timeout: float | None = None) -> Admission:
    run = store.get_run(run_id)
    if run is None:
        raise NotResumable(f"no such run {run_id}")
    spec = JobSpec.from_json(run["spec_json"])
    sha = artifacts.latest(store, run_id, ("partial", "rejected", "complete"))
    if sha is not None and not artifacts.verify(home, sha):
        raise NotResumable(f"saved snapshot {sha} fails its hash check; inspect `malaclaw artifacts {run_id}` "
                           "before resuming")
    adm = admit(store, home, spec, run_id=run_id, budget_id=budget_id if budget_id is not None else _KEEP)
    if adm.attempt_id:
        seed = artifacts.artifact_path(home, sha) if sha else None
        extra = {"CONTINUE.md": continuation_note} if continuation_note else None
        launch(store, home, adm.attempt_id, spec, extra_files=extra, seed_dir=seed)
        if wait:
            wait_run(store, run_id, timeout=timeout)
    return adm
