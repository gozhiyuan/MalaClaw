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
    "budget_exhausted": "The budget is exhausted. Create a new budget explicitly and resume with it.",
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
    b = c.execute("SELECT * FROM budgets WHERE id=?", (budget_id,)).fetchone()
    q = "SELECT a.* FROM attempts a JOIN runs r ON r.id=a.run_id WHERE r.budget_id=?"
    atts = [dict(r) for r in c.execute(q, (budget_id,))]
    unknown_usage = {r["attempt_id"] for r in c.execute(
        "SELECT u.attempt_id FROM usage u JOIN attempts a ON a.id=u.attempt_id JOIN runs r ON r.id=a.run_id "
        "WHERE r.budget_id=? AND u.known=0", (budget_id,))}
    tokens = c.execute(
        "SELECT COALESCE(SUM(u.value),0) FROM usage u JOIN attempts a ON a.id=u.attempt_id "
        "JOIN runs r ON r.id=a.run_id WHERE r.budget_id=? AND u.kind IN ('input_tokens','output_tokens')",
        (budget_id,)).fetchone()[0]
    unk = [a["id"] for a in atts if a["phase"] == "ended" and a["usage_disposition"] is None
           and (a["dispatch"] == "uncertain" or a["id"] in unknown_usage)]
    return {
        "budget": dict(b),
        "unknown": unk,
        "charge": sum(1 for a in atts if a["dispatch"] != "known_not_dispatched"),
        "live": [a["id"] for a in atts if a["phase"] != "ended"],
        "tokens": tokens,
    }


def _hold(store, c, run_id, status, reason, **fmt) -> None:
    store.set_run(c, run_id, exec_status=status, reason=reason,
                  next_action=NEXT_ACTIONS.get(reason, "").format(run=run_id, **fmt))


def admit(store: Store, home: Home, spec: JobSpec, run_id: str | None = None, now=time.time) -> Admission:
    adapter = spec.make_adapter()
    with store.tx() as c:
        if run_id is None and spec.reuse:
            for row in c.execute("SELECT id FROM runs WHERE job_type=? AND input_hash=? AND spec_hash=? "
                                 "AND exec_status='completed' ORDER BY created_at DESC",
                                 (spec.job_type, spec.input_hash(), spec.spec_hash())).fetchall():
                sha = c.execute("SELECT sha256 FROM artifacts WHERE run_id=? AND kind='complete' "
                                "ORDER BY created_at DESC LIMIT 1", (row["id"],)).fetchone()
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
        n_live = c.execute("SELECT COUNT(*) FROM attempts WHERE phase!='ended'").fetchone()[0]
        if n_live >= home.max_workers():
            _hold(store, c, run_id, "queued", "capacity")
            return Admission(run_id, None, "queued", "capacity")
        if spec.budget_id:
            st = _budget_state(c, spec.budget_id)
            b = st["budget"]
            if st["unknown"]:
                _hold(store, c, run_id, "blocked", "unknown_usage", ids=", ".join(st["unknown"]))
                return Admission(run_id, None, "blocked", "unknown_usage")
            if b["invocation_limit"] is not None and st["charge"] >= b["invocation_limit"]:
                _hold(store, c, run_id, "blocked", "budget_exhausted")
                return Admission(run_id, None, "blocked", "budget_exhausted")
            if b["token_limit"] is not None:
                if st["live"]:
                    _hold(store, c, run_id, "queued", "budget_serialised")
                    return Admission(run_id, None, "queued", "budget_serialised")
                if st["tokens"] >= b["token_limit"]:
                    _hold(store, c, run_id, "blocked", "budget_exhausted")
                    return Admission(run_id, None, "blocked", "budget_exhausted")
        ok, why = qualification_ok(home, adapter)
        if not ok:
            _hold(store, c, run_id, "blocked", "adapter_unqualified", why=why)
            return Admission(run_id, None, "blocked", "adapter_unqualified")
        run = c.execute("SELECT current_fence FROM runs WHERE id=?", (run_id,)).fetchone()
        fence = run["current_fence"] + 1
        seq = c.execute("SELECT COUNT(*) FROM attempts WHERE run_id=?", (run_id,)).fetchone()[0] + 1
        attempt_id = new_id("att")
        c.execute("INSERT INTO attempts(id, run_id, seq, fence, phase, dispatch, deadline_at, adapter_id,"
                  " adapter_config_sha, reserved_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                  (attempt_id, run_id, seq, fence, "reserved", "none", t + spec.limits.wall_seconds,
                   adapter.id, adapter.config_sha(), t, t))
        store.set_run(c, run_id, current_fence=fence, exec_status="running", reason=None, next_action=None)
        return Admission(run_id, attempt_id, "running", None)


def accept_usage(store: Store, attempt_id: str, by: str) -> None:
    with store.tx() as c:
        store.set_attempt(c, attempt_id, usage_disposition="accepted_unknown", disposition_by=by,
                          disposition_at=time.time())
