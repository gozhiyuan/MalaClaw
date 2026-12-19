-- The store schema of an earlier release (before write-ahead start records), for upgrade tests.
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
CREATE INDEX IF NOT EXISTS runs_reuse ON runs(job_type, input_hash, spec_hash, exec_status);
