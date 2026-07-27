# MalaClaw workflow examples

These are the current, durable-flow examples. Each one is a project-local
`malaclaw.yaml` contract: declared artifacts, validators, bounded worker
permissions, approvals, and resumable state. They are intentionally separate
from the legacy OpenClaw starter catalog.

| Example | Demonstrates | First command | Live worker |
| --- | --- | --- | --- |
| [`repository-survey`](./workflows/repository-survey/) | A reviewed repository survey with explicit evidence and release artifacts. | `malaclaw flow run --runtime dry-run` | `codex` or `claude-code` |
| [`reviewed-change`](./workflows/reviewed-change/) | Plan → approval → implementation → deterministic verification. | `malaclaw flow run --runtime dry-run` | `codex` or `claude-code` |
| [`harness-native-crew`](./workflows/harness-native-crew/) | A bounded researcher/critic/synthesizer collaboration inside one durable unit. | `malaclaw validate` | `codex` or `claude-code` |
| [`modular-report`](./workflows/modular-report/) | Typed SDK composition and a reusable deterministic evidence-audit module. | `malaclaw compile …` | Source-checkout SDK example |

## Use an example safely

Copy one of the self-contained workflow directories into a disposable workspace
or the project you want to operate on. Run validation and a dry run first for
the repository-survey and reviewed-change examples. A dry run writes only
placeholder artifacts and records normal flow state; it never spends model
quota. Inspect and approve any review gates before a live run.

`harness-native-crew` deliberately starts with validation rather than a generic
dry run: its output is evidence-schema constrained, so a placeholder result is
not a meaningful demonstration. `modular-report` is also intentionally
different: it is an SDK/source-checkout composition example, so follow its own
README.

```bash
cp -R examples/workflows/repository-survey /tmp/repository-survey
cd /tmp/repository-survey
malaclaw validate
malaclaw flow run --runtime dry-run
malaclaw flow report
```

Once the contract and approval artifacts look right, reset the dry-run state
and use the harness you have authenticated:

```bash
malaclaw flow run --reset --runtime codex
# or: malaclaw flow run --reset --runtime claude-code
```

`--runtime` selects the default worker for stages that do not pin a runtime.
The reviewed-change example intentionally pins its final verifier to `script`:
deterministic checks should not be delegated to a model.

## Legacy provisioning catalog

`starters/`, `demo-projects/`, and `packs/` remain supported for existing
OpenClaw-oriented team/workspace provisioning. They are not promised to be
turnkey integrations: their cards declare third-party APIs, skills, and local
capabilities that an operator must configure. Use them when you specifically
want a provisioned team workspace; use the examples above for new Claude Code
or Codex workflow projects.
