---
name: design-workflow
description: Design MalaClaw workflows with durable stages, artifacts, runtimes, bounded fanout, retries, and human approval gates.
---

# Design a MalaClaw Workflow

Keep `malaclaw.yaml` the IR v2 execution contract. Give every stage explicit
`inputs`, `outputs`, `reads`, `owns`, `writes`, owner, runtime, validators,
and bounded retry/loop/foreach limits. A worker may read only what the stage
declares; do not rely on ambient workspace files or loose mid-path globs.

For an application extension, read [checked authoring](references/checked-authoring.md).
Prefer reusable SDK modules over duplicating stage fragments. `artifactStage`
derives the effect envelope from declared artifacts; explicitly add transitive
tool/helper reads and optional/intermediate writes. `composeModules` checks
concrete artifact wiring and schema identities for enabled straight-line
modules. It does not audit helper effects or prove a conditional output exists.

Keep a small domain lifecycle and durable artifact checkpoints. Let workers
choose intellectual moves within a declared capability catalog; do not encode
every thought as a stage. Separate immutable integrity constraints,
user-selected acceptance requirements, and advisory quality guidance. The
engine enforces the declared procedure; domain evaluators supply judgments.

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
An offline rehearsal is not evidence of live output quality. Before provider
spend, exercise isolation, validation, commit, downstream materialization and
resume with deterministic workers; show unresolved assumptions and budget risks.
