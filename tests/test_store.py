import sqlite3

import pytest

from malaclaw.home import get_home
from malaclaw.store import Store, new_id


def _run(store, run_id="run-1"):
    with store.tx() as c:
        c.execute(
            "INSERT INTO runs(id, app, job_type, input_hash, spec_hash, spec_json, exec_status, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,0,0)",
            (run_id, "t", "j", "i", "s", "{}", "queued"),
        )
    return run_id


def _attempt(store, run_id, attempt_id, phase="reserved"):
    with store.tx() as c:
        c.execute(
            "INSERT INTO attempts(id, run_id, seq, fence, phase, reserved_at, updated_at) VALUES(?,?,?,?,?,0,0)",
            (attempt_id, run_id, 1, 1, phase),
        )


def test_home_respects_env(tmp_path, monkeypatch):
    monkeypatch.setenv("MALACLAW_HOME", str(tmp_path / "x"))
    h = get_home().ensure()
    assert h.root == tmp_path / "x"
    assert h.artifacts.is_dir() and h.tmp.is_dir() and h.attempts.is_dir()


def test_schema_wal_mode(store):
    with store.read() as c:
        assert c.execute("PRAGMA journal_mode").fetchone()[0] == "wal"


def test_one_live_attempt_per_run(store):
    run = _run(store)
    _attempt(store, run, "a1")
    with pytest.raises(sqlite3.IntegrityError):
        _attempt(store, run, "a2")
    with store.tx() as c:
        store.set_attempt(c, "a1", phase="ended")
    _attempt(store, run, "a2")
    assert store.live_attempt(run)["id"] == "a2"


def test_usage_upsert_and_known_flag(store):
    run = _run(store)
    _attempt(store, run, "a1", phase="ended")
    _attempt(store, run, "a2")
    with store.tx() as c:
        store.add_usage(c, "a1", "input_tokens", 5, True)
        store.add_usage(c, "a1", "input_tokens", 7, True)
        store.add_usage(c, "a2", "input_tokens", 3, False)
    u = store.usage_for_run(run)
    assert u["input_tokens"] == {"value": 10, "known": False}


def test_budget_create(store):
    bid = store.create_budget(token_limit=100, invocation_limit=2, wall_seconds_limit=None)
    assert bid.startswith("budget-")
    with store.read() as c:
        row = c.execute("SELECT * FROM budgets WHERE id=?", (bid,)).fetchone()
    assert row["token_limit"] == 100 and row["invocation_limit"] == 2


def test_new_id_shape():
    assert len(new_id("run")) == len("run-") + 12
