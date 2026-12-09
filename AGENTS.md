# MalaClaw v2 agent guide

`AGENTS.md` is the single source for every coding harness on this line; `CLAUDE.md` only points here.
This file is for the `main-v2` line (Python). The legacy TypeScript implementation lives on `main`
and at tag `legacy-final`; do not apply its rules or layout here.

## What this is

MalaClaw v2 is an execution core for single-session agent jobs: durable runs and attempts (SQLite, WAL),
content-addressed immutable artifacts with fenced publication, a detached per-attempt supervisor
(deadline, cancellation, partial snapshots), explicit resume, admission with worker limits and budget
reservations, and truthful usage accounting (unknown stays unknown). Adapters: a deterministic script
adapter and a qualified Claude Code adapter. `README.md` has the CLI and lifecycle guarantees.

## Branches

- Develop from `main-v2`; open PRs against `main-v2`, never `main`.
- Branch from `origin/main-v2`. Do not merge or rebase `main` into it.

## Setup, test, lint

Python >= 3.12, managed with `uv`; no runtime dependencies, dev group is `pytest`.

```bash
uv sync                # create .venv from uv.lock
uv run pytest -q       # full suite, ~70s, 147 tests; uses a fake Claude CLI, no live calls
uv run pytest -q tests/test_store.py   # one file
```

There is no linter or formatter configured (no ruff/flake8/mypy in `pyproject.toml`); do not invent a
lint step. Tests set `MALACLAW_FORBID_REAL_CLAUDE=1`, which refuses the real `claude` executable.
`malaclaw qualify --live` makes real calls: never run it unless explicitly asked.

## Source layout

- `src/malaclaw/cli.py` — `malaclaw` entry point (status, cancel, resume, artifacts, settle, budget, ...)
- `store.py` — SQLite store: runs, attempts, budgets, admission
- `jobs.py` — `JobSpec`, limits, `Validation`, `load_validator`, guard manifest
- `supervise.py` — per-attempt supervisor: deadline, cancel, snapshots, validation
- `guardian.py`, `procs.py` — worker launch through the guardian; process-group cleanup
- `artifacts.py` — content-addressed artifacts and publication
- `adapters/` — `base.py`, `script.py`, `claude_code.py`
- `qualify.py` — live qualification of the Claude Code adapter
- `home.py` — state directory (`$MALACLAW_HOME`, default `~/.malaclaw`)
- `tests/` — one `test_*.py` per area; `tests/fakes/` holds the fake Claude CLI, fake validators, helpers

## MrMaLiang validator contract

The design spec lives in MrMaLiang (`docs/specs/2026-10-17-greenfield-v2-design.md`, §3–§5). In code the
contract is `JobSpec.validator`: a `"module:function"` string resolved by `jobs.load_validator`, called as
`fn(out_dir: Path) -> Validation`. A validator that raises marks the output invalid rather than losing the
run. Keep this signature stable; changing it breaks MrMaLiang callers. Test validators are in
`tests/fakes/fake_validators.py`.

## Rules

- Tests and fixtures must contain no secrets, tokens, credentials, or real user data; use synthetic values.
- Never retry jobs automatically; unknown usage stays unknown (see README).
- Do not touch the user's real `~/.malaclaw`; tests use temporary homes.
