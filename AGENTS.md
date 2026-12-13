# MalaClaw v2 agent guide

`AGENTS.md` is the single source for every coding harness on this line; `CLAUDE.md` only points here.
This file is for the `main-v2` line (Python). The legacy TypeScript implementation lives on `main`
and at tag `legacy-final`; do not apply its rules or layout here.

## What this is

MalaClaw v2 is an execution core for single-session agent jobs: durable runs and attempts (SQLite, WAL),
content-addressed immutable artifacts with fenced publication, a detached per-attempt supervisor
(deadline, cancellation, partial snapshots), explicit resume, admission with worker limits and budget
reservations, and truthful usage accounting (unknown stays unknown). Adapters: a deterministic script
adapter and a qualified Claude Code adapter. Two execution backends: `native` (the default, everything
above) and an optional `orca` backend that dispatches workers through `orca orchestration` and accepts their
output with the shared `accept()`. Offline Application config: `malaclaw config validate|plan`.
`README.md` has the CLI and lifecycle guarantees.

## Branches

- Develop from `main-v2`; open PRs against `main-v2`, never `main`.
- Branch from `origin/main-v2`. Do not merge or rebase `main` into it.

## Setup, test, lint

Python >= 3.12, managed with `uv`; no runtime dependencies, dev group is `pytest`. The optional `config`
extra adds PyYAML for `malaclaw config`; without it the config tests are skipped.

```bash
uv sync                                  # create .venv from uv.lock
uv run --extra config pytest -q          # full suite, ~145s, 475 tests (+18 opt-in skipped); fakes only
uv run pytest -q tests/test_store.py     # one file
```

There is no linter or formatter configured (no ruff/flake8/mypy in `pyproject.toml`); do not invent a
lint step. Tests set `MALACLAW_FORBID_REAL_CLAUDE=1`, which refuses the real `claude` executable, and
`MALACLAW_FORBID_REAL_ORCA=1`, which refuses any `orca` executable that lacks the fake's marker. Orca tests
use the `fake_bin` fixture, which puts fake `orca` and `mrmaliang` CLIs first on `PATH`.
`malaclaw qualify --live` makes real calls, and any real `orca` call can start workers: never run either
unless explicitly asked. `tests/isolated_orca/` is an opt-in harness that starts its own `orca serve` in a
temporary profile with fake agents (`tests/fakes/fake_orca_agent.py`); it is skipped unless
`MALACLAW_ISOLATED_ORCA` is set, never runs in CI, and should be run only when asked (see README).

## Source layout

- `src/malaclaw/cli.py` — `malaclaw` entry point (status, cancel, resume, artifacts, settle, budget,
  `config validate|plan`, `orca start|collect|cancel|pending|reconcile`, `run --backend`)
- `store.py` — SQLite store: runs, attempts, budgets, admission
- `jobs.py` — `JobSpec`, limits, `Validation`, `load_validator`, guard manifest
- `supervise.py` — per-attempt supervisor: deadline, cancel, snapshots, validation
- `guardian.py`, `procs.py` — worker launch through the guardian; process-group cleanup
- `artifacts.py` — content-addressed artifacts and publication
- `accept.py` — shared acceptance: guard manifest, required outputs, manifest validators, fenced publish
- `config.py` — offline Application config (`malaclaw/v1`) and the pinned MrMaLiang contract loader
- `backends/` — `base.py` (`Backend`, `Handle`, `Observation`), `native.py` (wraps `jobs`), `orca.py`
- `adapters/` — `base.py`, `script.py`, `claude_code.py`
- `qualify.py` — live qualification of the Claude Code adapter
- `home.py` — state directory (`$MALACLAW_HOME`, default `~/.malaclaw`)
- `tests/` — one `test_*.py` per area; `tests/fakes/` holds the fake Claude, Orca and MrMaLiang CLIs and
  fake validators; `tests/fixtures/mrmaliang/` is the vendored, pinned validator contract

## MrMaLiang validator contract

The design spec lives in MrMaLiang (`docs/specs/2026-10-17-greenfield-v2-design.md`, §3–§5). In code the
contract is `JobSpec.validator`: a `"module:function"` string resolved by `jobs.load_validator`, called as
`fn(out_dir: Path) -> Validation`. A validator that raises marks the output invalid rather than losing the
run. Keep this signature stable; changing it breaks MrMaLiang callers. Test validators are in
`tests/fakes/fake_validators.py`.

The Orca backend uses the CLI contract instead: validators run by manifest name as subprocesses, and the exit
code plus a JSON report (checked against the pinned report schema) decide the verdict. Only exit 0 with
`status: pass` passes; anything unknown is `error`; output is `complete` only after a deliverable gate passed.
Producers get a fresh, empty output folder per run and their output is read only after a pass (never after
exit 4), checked against the report's `outputs` and `out_dir` digest. A partial delivery never completes a run.
When render selects Tectonic it needs `MALACLAW_TECTONIC_CACHE`; never download a cache at accept time.
The pin (commit and SHA-256 per file) is in `examples/research-paper.yaml` and checked by
`tests/test_contract_pin.py`. To move it, copy the files from MrMaLiang read-only and update both.

## Rules

- Tests and fixtures must contain no secrets, tokens, credentials, or real user data; use synthetic values.
- Never retry jobs automatically; unknown usage stays unknown (see README).
- Orca mode: never send a fresh `worker-start` to recover a lost reply; reconcile by dispatch only. The wall
  limit there is soft; never claim a hard limit.
- Do not touch the user's real `~/.malaclaw`; tests use temporary homes.
