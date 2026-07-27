# MalaClaw examples

Every example is a project-local `malaclaw.yaml` contract: declared artifacts,
validators, bounded worker permissions, approvals, and resumable state.

## Start here

Two complete, runnable projects. Both rehearse end to end with **no model
spend**, and both are exercised by CI on every commit.

| Example | What it is | Rehearse it |
| --- | --- | --- |
| [`bug-fix-queue`](./bug-fix-queue/) | A Python repository with three real bugs. Claude Code plans, Codex repairs one bounded unit per issue, a script certifies each patch against the recorded baseline, a human approves the release. | `malaclaw flow run --simulate` |
| [`offsite-planner`](./offsite-planner/) | Non-coding: research venues, have a second worker independently check every claim, enforce budget ceilings arithmetically, draft messages, stop for approval. Ships local HTML fixtures — no network or accounts. | `malaclaw flow run --simulate` |

`--simulate` serves every model, API, and remote-job unit from `dry-run` while
`script` units still execute, so validators, artifact contracts, gates, and
durable state are all exercised for real. It only ever downgrades: a rehearsal
cannot start spending.

## Focused reference workflows

Smaller examples, each isolating one mechanism.

| Example | Demonstrates | First command | Live worker |
| --- | --- | --- | --- |
| [`repository-survey`](./workflows/repository-survey/) | A reviewed repository survey with explicit evidence and release artifacts. | `malaclaw flow run --runtime dry-run` | `codex` or `claude-code` |
| [`reviewed-change`](./workflows/reviewed-change/) | Plan → approval → implementation → deterministic verification. | `malaclaw flow run --runtime dry-run` | `codex` or `claude-code` |
| [`harness-native-crew`](./workflows/harness-native-crew/) | A bounded researcher/critic/synthesizer collaboration inside one durable unit. | `malaclaw validate` | `codex` or `claude-code` |
| [`modular-report`](./workflows/modular-report/) | Typed SDK composition: the same module used twice at different strictness levels. | `malaclaw compile …` | Source-checkout SDK example |
| [`modules/evidence-audit`](./modules/evidence-audit/) | The module protocol — `defineModule`, a Zod config schema, namespaced stage ids, and bundled deterministic scripts. Consumed by `modular-report`. | *(a module, not a runnable workflow)* | — |

`harness-native-crew` deliberately starts with validation rather than a dry run:
its output is evidence-schema constrained, so a placeholder result is not a
meaningful demonstration. `modular-report` and `evidence-audit` are
source-checkout SDK examples — follow their own READMEs.

## Use an example safely

Copy a self-contained directory into a disposable workspace, or into the project
you want to operate on:

```bash
cp -R examples/workflows/repository-survey /tmp/repository-survey
cd /tmp/repository-survey
malaclaw validate
malaclaw flow run --simulate
malaclaw flow report
```

Rehearse before spending, and inspect every review gate before a live run. Then
use the harness you have authenticated:

```bash
malaclaw flow run --reset --runtime codex
# or: malaclaw flow run --reset --runtime claude-code
```

### Which runtime actually runs a stage

Resolution order, strongest first:

1. the stage's own `runtime:` — a contract the author pinned,
2. `model_tier:`,
3. `--runtime` on the command line — explicit intent for this invocation,
4. `runtime_policy.primary` — the manifest's default.

So `--runtime` selects the worker only for stages that do not pin one.
`reviewed-change` deliberately pins its final verifier to `script`, and
`bug-fix-queue` pins all five of its stages: deterministic checks must never be
delegated to a model, whatever flag is passed. `--simulate` is the one switch
that stands in for pinned agent stages, which is why the two flagship examples
can be rehearsed at all.

## Designing your own

[`docs/use-cases.md`](../docs/use-cases.md) catalogues 68 workflows across seven
domains, with the six patterns that generalise furthest called out. Start from
whichever example above is structurally closer — `bug-fix-queue` for a queue of
independent cases, `offsite-planner` for research-to-decision — and change the
domain, not the skeleton.
