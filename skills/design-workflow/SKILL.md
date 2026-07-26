---
name: design-workflow
description: Design MalaClaw workflows with durable stages, artifacts, runtimes, bounded fanout, retries, and human approval gates.
---

# Design a MalaClaw Workflow

Keep `malaclaw.yaml` the execution IR. Give every stage explicit inputs,
outputs, owner, runtime, validators, and bounded retry/loop/foreach limits.
Use scripts for deterministic verification and harness workers for judgment.

Validate before execution:

```bash
malaclaw validate
malaclaw flow run --runtime dry-run
```

Model-spending or destructive work requires an explicit approval gate.
