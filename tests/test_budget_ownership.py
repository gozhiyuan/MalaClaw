"""T02: each attempt is charged to the budget that admitted it."""
import multiprocessing as mp
import os
import sqlite3
import time

import pytest

from malaclaw import jobs
from malaclaw.home import get_home
from malaclaw.store import Store
from test_admission import spec


def _end(store, aid, **f):
    with store.tx() as c:
        store.set_attempt(c, aid, phase="ended", **f)


def _interrupt(store, run_id):
    with store.tx() as c:
        store.set_run(c, run_id, exec_status="interrupted", reason=None)


def charge(store, b):
    with store.read() as c:
        return jobs._budget_state(c, b)["charge"]


def test_switching_budget_does_not_move_history(store, home):
    a_b, b_b = store.create_budget(None, 1, None), store.create_budget(None, 1, None)
    first = jobs.admit(store, home, spec("x", a_b))
    _end(store, first.attempt_id, dispatch="dispatched")
    _interrupt(store, first.run_id)
    second = jobs.admit(store, home, spec("x", a_b), run_id=first.run_id, budget_id=b_b)
    assert second.attempt_id, second
    assert (charge(store, a_b), charge(store, b_b)) == (1, 1)
    assert store.get_attempt(first.attempt_id)["budget_id"] == a_b
    assert store.get_attempt(second.attempt_id)["budget_id"] == b_b
    assert store.get_run(first.run_id)["budget_id"] == b_b
    assert store.usage_for_run(first.run_id) == {}  # cumulative view spans both attempts


def test_other_run_cannot_use_spent_slot(store, home):
    a_b = store.create_budget(None, 1, None)
    first = jobs.admit(store, home, spec("x", a_b))
    _end(store, first.attempt_id, dispatch="dispatched")
    other = jobs.admit(store, home, spec("y", a_b))
    assert (other.exec_status, other.reason) == ("blocked", "budget_exhausted")


def test_refusal_releases_only_own_reservation(store, home):
    b = store.create_budget(None, 2, None)
    one = jobs.admit(store, home, spec("x", b))
    two = jobs.admit(store, home, spec("y", b))
    _end(store, one.attempt_id, dispatch="known_not_dispatched")
    _end(store, two.attempt_id, dispatch="uncertain")
    assert charge(store, b) == 1


def test_old_unknown_usage_stays_with_old_budget(store, home):
    a_b, b_b = store.create_budget(None, None, None), store.create_budget(None, None, None)
    first = jobs.admit(store, home, spec("x", a_b))
    with store.tx() as c:
        store.add_usage(c, first.attempt_id, "input_tokens", 3, False)
    _end(store, first.attempt_id, dispatch="dispatched")
    _interrupt(store, first.run_id)
    jobs.accept_usage(store, first.attempt_id, by="me")
    second = jobs.admit(store, home, spec("x", a_b), run_id=first.run_id, budget_id=b_b)
    assert second.attempt_id
    with store.read() as c:
        assert jobs._budget_state(c, a_b)["unknown_total"] == [first.attempt_id]
        assert jobs._budget_state(c, b_b)["unknown_total"] == []
    assert store.get_attempt(first.attempt_id)["usage_disposition"] == "accepted_unknown"


def test_budget_change_refused_for_active_or_ineligible_run(store, home):
    a_b, b_b = store.create_budget(None, 5, None), store.create_budget(None, 5, None)
    first = jobs.admit(store, home, spec("x", a_b))
    with pytest.raises(jobs.AlreadyActive):
        jobs.admit(store, home, spec("x", a_b), run_id=first.run_id, budget_id=b_b)
    assert store.get_run(first.run_id)["budget_id"] == a_b
    _end(store, first.attempt_id, dispatch="dispatched")
    with store.tx() as c:
        store.set_run(c, first.run_id, exec_status="completed")
    with pytest.raises(jobs.NotResumable):
        jobs.admit(store, home, spec("x", a_b), run_id=first.run_id, budget_id=b_b)
    assert store.get_run(first.run_id)["budget_id"] == a_b


def _race(root, budget, name, q):
    os.environ["MALACLAW_HOME"] = root
    h = get_home()
    q.put(jobs.admit(Store(h), h, spec(name, budget)).attempt_id is not None)


def test_concurrent_admission_respects_remaining_allowance(store, home):
    b = store.create_budget(None, 2, None)
    used = jobs.admit(store, home, spec("pre", b))
    _end(store, used.attempt_id, dispatch="dispatched")
    ctx = mp.get_context("spawn")
    q = ctx.Queue()
    ps = [ctx.Process(target=_race, args=(str(home.root), b, f"r{i}", q)) for i in range(4)]
    [p.start() for p in ps]
    [p.join(30) for p in ps]
    assert [q.get(timeout=5) for _ in ps].count(True) == 1


OLD_SCHEMA = """
CREATE TABLE budgets(id TEXT PRIMARY KEY, token_limit INTEGER, invocation_limit INTEGER,
  wall_seconds_limit INTEGER, created_at REAL NOT NULL);
CREATE TABLE runs(id TEXT PRIMARY KEY, app TEXT NOT NULL, job_type TEXT NOT NULL,
  input_hash TEXT NOT NULL, spec_hash TEXT NOT NULL, spec_json TEXT NOT NULL,
  exec_status TEXT NOT NULL, artifact_status TEXT NOT NULL DEFAULT 'none',
  reason TEXT, next_action TEXT, budget_id TEXT REFERENCES budgets(id),
  current_fence INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE attempts(id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
  seq INTEGER NOT NULL, fence INTEGER NOT NULL, phase TEXT NOT NULL, dispatch TEXT NOT NULL DEFAULT 'none',
  sup_pid INTEGER, sup_start TEXT, worker_pid INTEGER, worker_pgid INTEGER, worker_start TEXT,
  deadline_at REAL, adapter_id TEXT, adapter_config_sha TEXT, session_id TEXT, workdir TEXT,
  reserved_at REAL NOT NULL, started_at REAL, ended_at REAL, outcome TEXT, reason TEXT,
  usage_disposition TEXT, disposition_by TEXT, disposition_at REAL,
  cancel_requested INTEGER NOT NULL DEFAULT 0, updated_at REAL NOT NULL);
CREATE UNIQUE INDEX one_active ON attempts(run_id) WHERE phase != 'ended';
CREATE TABLE usage(attempt_id TEXT NOT NULL REFERENCES attempts(id), kind TEXT NOT NULL,
  value INTEGER NOT NULL, known INTEGER NOT NULL, PRIMARY KEY(attempt_id, kind));
CREATE TABLE artifacts(sha256 TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT,
  kind TEXT NOT NULL, created_at REAL NOT NULL, PRIMARY KEY(sha256, run_id, kind));
"""


def test_schema_upgrade_from_prior_v2_database(tmp_path, monkeypatch):
    root = tmp_path / "old home"
    root.mkdir()
    db = sqlite3.connect(root / "malaclaw.db")
    db.executescript(OLD_SCHEMA)
    t = time.time()
    db.execute("INSERT INTO budgets VALUES('budget-old', NULL, 1, NULL, ?)", (t,))
    db.execute("INSERT INTO runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status, budget_id,"
               " created_at, updated_at) VALUES('run-old','t','j','i','s','{}','interrupted','budget-old',?,?)", (t, t))
    db.execute("INSERT INTO attempts(id, run_id, seq, fence, phase, dispatch, reserved_at, updated_at)"
               " VALUES('att-old','run-old',1,1,'ended','dispatched',?,?)", (t, t))
    db.commit()
    db.close()
    monkeypatch.setenv("MALACLAW_HOME", str(root))
    store = Store(get_home())
    assert store.get_attempt("att-old")["budget_id"] is None  # ownership is not fabricated
    assert list(root.glob("malaclaw.db.bak-*"))
    notes = store.meta()
    assert "unknown budget ownership" in notes["migration_budget_ownership"]
    with store.read() as c:
        assert jobs._budget_state(c, "budget-old")["unattributed"] == 1
    Store(get_home())  # idempotent: no second backup
    assert len(list(root.glob("malaclaw.db.bak-*"))) == 1
