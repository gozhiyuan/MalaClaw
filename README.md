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
malaclaw qualify --live                     # live probes; required before any claude_code job
malaclaw budget create [--tokens N] [--invocations N] [--wall S]
malaclaw reconcile
```

State lives in `$MALACLAW_HOME` (default `~/.malaclaw`). No job is retried automatically.

Development: `uv run pytest -q` (fake Claude CLI; no live calls).
