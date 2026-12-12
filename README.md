# MalaClaw v2

Execution core for single-session agent jobs: durable runs and attempts (SQLite, WAL), content-addressed
immutable artifacts with fenced publication, a detached per-attempt supervisor (deadline, cancellation,
partial snapshots), explicit resume, admission with worker limits and budget reservations, and truthful
usage accounting (unknown stays unknown). Adapters: a deterministic script adapter and a qualified
Claude Code adapter.

Design spec: MrMaLiang `docs/specs/2026-10-17-greenfield-v2-design.md` (§3–§5).
Legacy implementation: tag `legacy-final`.

```bash
malaclaw status [RUN] | cancel RUN | resume RUN [--note] [--budget] | artifacts RUN
malaclaw accept-usage ATTEMPT --by NAME     # explicit disposition; usage stays recorded as unknown
malaclaw settle ATTEMPT --by NAME           # end an `uncertain` worker after confirming it is stopped
malaclaw qualify --live                     # live probes; required before any claude_code job
malaclaw budget create [--tokens N] [--invocations N] [--wall S]
malaclaw reconcile
```

State lives in `$MALACLAW_HOME` (default `~/.malaclaw`). No job is retried automatically.

Lifecycle guarantees:
- Workers start through a guardian that runs nothing until the supervisor has durably registered it and sent
  "go". A missing launch marker therefore proves non-dispatch. The guardian stops the worker if the supervisor
  disappears, or at a hard deadline.
- A worker that cannot be confirmed stopped puts its attempt in `uncertain`, which blocks the run and holds
  capacity until `settle`. Accepting unknown usage does not settle a worker.
- Each attempt is charged to the budget that admitted it (`attempts.budget_id`). Budgets enforce invocation,
  token (soft) and wall-time limits.
- Resume uses the newest verified snapshot as authoritative input.

Tests set `MALACLAW_FORBID_REAL_CLAUDE=1`, which refuses the real `claude` executable.

Development: `uv run pytest -q` (fake Claude CLI; no live calls).

Install `malaclaw[config]` for offline Application validation and planning. The `validators` block points to a MrMaLiang contract directory relative to the YAML file and records the upstream commit and SHA-256 digests of the manifest, both schemas, five example reports and the contract document. Templates and briefs are relative to the YAML file. An `input:<relative-path>` reference names a file supplied at run time, and `artifact:<id>` stages an accepted upstream output. Any other input value is a local path, and an unknown `word:` prefix is rejected. Each path under `artifacts.<id>.paths` is an output of a job that lists that artifact in `outputs`. Producer and validator inputs bind manifest placeholder names to a declared artifact and a concrete path relative to its job output.

The plan shows Orca commands with placeholders and describes the planned validator steps. Pass `--trust-manifest` to print argv for implemented entries from a manifest you trust. The plan refuses command lines for unimplemented entries.

```bash
uv run --extra config malaclaw config validate examples/research-paper.yaml
uv run --extra config malaclaw config plan examples/research-paper.yaml
uv run --extra config pytest -q
```
