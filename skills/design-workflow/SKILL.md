---
name: design-workflow
description: Design MalaClaw workflows with durable stages, artifacts, runtimes, bounded fanout, retries, and human approval gates.
---

# Design a MalaClaw Workflow

Keep `malaclaw.yaml` the IR v2 execution contract. Give every stage explicit
`inputs`, `outputs`, `reads`, `owns`, `writes`, owner, runtime, validators,
and bounded retry/loop/foreach limits. A worker may read only what the stage
declares; do not rely on ambient workspace files or loose mid-path globs.

Use scripts for deterministic verification and harness workers for judgment.
Declare acceptance criteria against engine-owned observations, not a mutable
`reports/metrics.json` convention. A repair must name its corrective capability
and protected criteria; it cannot silently widen another unit's effects.

Validate before execution:

```bash
malaclaw validate
malaclaw flow run --runtime dry-run
```

Model-spending or destructive work requires an explicit approval gate.
