"""SQLite state store. All state transitions go through `Store.tx()` (BEGIN IMMEDIATE).

The Orca backend adds write-ahead start records, durable recovery claims, observation records, quarantines and
an append-only settlement table. The settlement table is an application audit trail: its triggers stop
MalaClaw's own code from rewriting it, but any process running as the same user can still write the file.
"""

from __future__ import annotations

import secrets
import sqlite3
import time
from contextlib import contextmanager
from typing import Iterator

from .home import Home

SCHEMA = """
CREATE TABLE IF NOT EXISTS budgets(id TEXT PRIMARY KEY, token_limit INTEGER, invocation_limit INTEGER,
  wall_seconds_limit INTEGER, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, app TEXT NOT NULL, job_type TEXT NOT NULL,
  input_hash TEXT NOT NULL, spec_hash TEXT NOT NULL, spec_json TEXT NOT NULL,
  exec_status TEXT NOT NULL, artifact_status TEXT NOT NULL DEFAULT 'none',
  reason TEXT, next_action TEXT, budget_id TEXT REFERENCES budgets(id),
  current_fence INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
  seq INTEGER NOT NULL, fence INTEGER NOT NULL, phase TEXT NOT NULL, dispatch TEXT NOT NULL DEFAULT 'none',
  sup_pid INTEGER, sup_start TEXT, worker_pid INTEGER, worker_pgid INTEGER, worker_start TEXT,
  deadline_at REAL, adapter_id TEXT, adapter_config_sha TEXT, session_id TEXT, workdir TEXT,
  reserved_at REAL NOT NULL, started_at REAL, ended_at REAL, outcome TEXT, reason TEXT,
  usage_disposition TEXT, disposition_by TEXT, disposition_at REAL,
  cancel_requested INTEGER NOT NULL DEFAULT 0, updated_at REAL NOT NULL, budget_id TEXT REFERENCES budgets(id),
  backend TEXT, backend_handle TEXT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS one_active ON attempts(run_id) WHERE phase != 'ended';
CREATE TABLE IF NOT EXISTS usage(attempt_id TEXT NOT NULL REFERENCES attempts(id), kind TEXT NOT NULL,
  value INTEGER NOT NULL, known INTEGER NOT NULL, PRIMARY KEY(attempt_id, kind));
CREATE TABLE IF NOT EXISTS artifacts(sha256 TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT,
  kind TEXT NOT NULL, created_at REAL NOT NULL, PRIMARY KEY(sha256, run_id, kind));
CREATE TABLE IF NOT EXISTS artifact_provenance(sha256 TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL,
  attempt_id TEXT NOT NULL, created_at REAL NOT NULL, PRIMARY KEY(sha256, run_id, kind, attempt_id));
CREATE INDEX IF NOT EXISTS runs_reuse ON runs(job_type, input_hash, spec_hash, exec_status);
CREATE TABLE IF NOT EXISTS start_records(attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
  request_id TEXT NOT NULL UNIQUE, argv_json TEXT NOT NULL, argv_sha256 TEXT NOT NULL,
  runtime_json TEXT NOT NULL, task_id TEXT NOT NULL, predecessor TEXT, first_send_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS recovery_claims(attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
  owner TEXT NOT NULL, pid INTEGER NOT NULL, pid_start TEXT, claimed_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS observations(attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
  interval REAL NOT NULL, root_json TEXT, tracked_json TEXT NOT NULL DEFAULT '{}',
  objects_json TEXT NOT NULL DEFAULT '[]', gaps_json TEXT NOT NULL DEFAULT '[]',
  notes_json TEXT NOT NULL DEFAULT '[]', first_poll_at REAL, last_poll_at REAL, polls INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS quarantines(attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
  run_id TEXT NOT NULL, class TEXT NOT NULL, reasons_json TEXT NOT NULL, evidence_json TEXT NOT NULL,
  evidence_sha256 TEXT NOT NULL, created_at REAL NOT NULL, cleared_at REAL);
CREATE TABLE IF NOT EXISTS settlements(id INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL,
  operator TEXT NOT NULL, approval_ref TEXT NOT NULL, reason TEXT NOT NULL, class TEXT NOT NULL,
  evidence_sha256 TEXT NOT NULL, inventory_sha256 TEXT NOT NULL, fence INTEGER NOT NULL, at REAL NOT NULL);
CREATE TRIGGER IF NOT EXISTS settlements_append_only_update BEFORE UPDATE ON settlements
  BEGIN SELECT RAISE(ABORT, 'settlements are append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlements_append_only_delete BEFORE DELETE ON settlements
  BEGIN SELECT RAISE(ABORT, 'settlements are append-only'); END;
"""


def new_id(prefix: str) -> str:
    return f"{prefix}-{secrets.token_hex(6)}"


class Store:
    def __init__(self, home: Home):
        self.home = home.ensure()
        with self._connect() as c:
            c.execute("PRAGMA journal_mode=WAL")
            c.executescript(SCHEMA)
        self._migrate()

    def _migrate(self) -> None:
        """v2.0 -> v2.1: attempts.budget_id records the budget that admitted each attempt.
        v2.1 -> v2.2: attempts.backend and attempts.backend_handle (JSON); NULL means native.
        One backup is taken before any pending step runs."""
        c = self._connect()
        try:
            cols = {r["name"] for r in c.execute("PRAGMA table_info(attempts)")}
            if {"budget_id", "backend", "backend_handle"} <= cols:
                return
            backup = self.home.db_path.with_name(f"malaclaw.db.bak-{int(time.time())}")
            dst = sqlite3.connect(backup)
            c.backup(dst)
            dst.close()
            c.execute("BEGIN IMMEDIATE")
            if "budget_id" not in cols:
                c.execute("ALTER TABLE attempts ADD COLUMN budget_id TEXT REFERENCES budgets(id)")
                n = c.execute("SELECT COUNT(*) FROM attempts a JOIN runs r ON r.id=a.run_id "
                              "WHERE r.budget_id IS NOT NULL").fetchone()[0]
                note = (f"{n} pre-migration attempt(s) have unknown budget ownership (runs.budget_id may have "
                        f"been reassigned); they are counted conservatively against their run's current budget. "
                        f"Backup: {backup.name}")
                c.execute("INSERT OR REPLACE INTO meta VALUES('migration_budget_ownership', ?)", (note,))
            for col in ("backend", "backend_handle"):
                if col not in cols:
                    c.execute(f"ALTER TABLE attempts ADD COLUMN {col} TEXT")
            c.execute("COMMIT")
        finally:
            c.close()

    def meta(self) -> dict:
        with self.read() as c:
            return {r["key"]: r["value"] for r in c.execute("SELECT key, value FROM meta")}

    def _connect(self) -> sqlite3.Connection:
        c = sqlite3.connect(self.home.db_path, timeout=30, isolation_level=None)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA foreign_keys=ON")
        c.execute("PRAGMA busy_timeout=30000")
        return c

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        c = self._connect()
        try:
            c.execute("BEGIN IMMEDIATE")
            try:
                yield c
            except BaseException:
                c.execute("ROLLBACK")
                raise
            c.execute("COMMIT")
        finally:
            c.close()

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        c = self._connect()
        try:
            yield c
        finally:
            c.close()

    # -- row helpers -------------------------------------------------------

    def create_budget(self, token_limit: int | None, invocation_limit: int | None,
                      wall_seconds_limit: int | None) -> str:
        bid = new_id("budget")
        with self.tx() as c:
            c.execute("INSERT INTO budgets VALUES(?,?,?,?,?)",
                      (bid, token_limit, invocation_limit, wall_seconds_limit, time.time()))
        return bid

    def get_run(self, run_id: str) -> dict | None:
        with self.read() as c:
            r = c.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
        return dict(r) if r else None

    def get_attempt(self, attempt_id: str) -> dict | None:
        with self.read() as c:
            r = c.execute("SELECT * FROM attempts WHERE id=?", (attempt_id,)).fetchone()
        return dict(r) if r else None

    def attempts_for(self, run_id: str) -> list[dict]:
        with self.read() as c:
            rows = c.execute("SELECT * FROM attempts WHERE run_id=? ORDER BY seq", (run_id,)).fetchall()
        return [dict(r) for r in rows]

    def list_runs(self, limit: int = 50) -> list[dict]:
        with self.read() as c:
            rows = c.execute("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        return [dict(r) for r in rows]

    def live_attempt(self, run_id: str) -> dict | None:
        with self.read() as c:
            r = c.execute("SELECT * FROM attempts WHERE run_id=? AND phase!='ended'", (run_id,)).fetchone()
        return dict(r) if r else None

    @staticmethod
    def _update(c: sqlite3.Connection, table: str, key: str, fields: dict) -> None:
        fields = {**fields, "updated_at": time.time()}
        cols = ", ".join(f"{k}=?" for k in fields)
        c.execute(f"UPDATE {table} SET {cols} WHERE id=?", (*fields.values(), key))

    def set_run(self, c: sqlite3.Connection, run_id: str, **fields) -> None:
        self._update(c, "runs", run_id, fields)

    def set_attempt(self, c: sqlite3.Connection, attempt_id: str, **fields) -> None:
        self._update(c, "attempts", attempt_id, fields)

    @staticmethod
    def add_usage(c: sqlite3.Connection, attempt_id: str, kind: str, value: int, known: bool) -> None:
        c.execute("INSERT INTO usage VALUES(?,?,?,?) ON CONFLICT(attempt_id, kind) DO UPDATE SET "
                  "value=excluded.value, known=excluded.known", (attempt_id, kind, int(value), int(known)))

    def usage_for_run(self, run_id: str) -> dict:
        with self.read() as c:
            rows = c.execute("SELECT u.kind, u.value, u.known FROM usage u JOIN attempts a ON a.id=u.attempt_id "
                             "WHERE a.run_id=?", (run_id,)).fetchall()
        out: dict[str, dict] = {}
        for r in rows:
            cur = out.setdefault(r["kind"], {"value": 0, "known": True})
            cur["value"] += r["value"]
            cur["known"] = cur["known"] and bool(r["known"])
        return out
