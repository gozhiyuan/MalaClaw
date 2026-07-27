# How MalaClaw Works

MalaClaw is a runtime-agnostic control plane with two layers:

1. a workflow engine for executing long-running projects,
2. provisioning adapters for rendering team workspaces into agent tools.

The workflow engine is the current MVP center.

## Choose the right entry point

For a new Claude Code or Codex project, begin with a durable-flow example in
[`examples/`](../examples/), validate it, and run it with `dry-run` before
selecting a live harness. Those examples define artifacts, validators,
approvals, and worker permissions in the same `malaclaw.yaml` that the engine
executes.

The `starters/`, `demo-projects/`, and `packs/` directories are a separate,
legacy-compatible OpenClaw provisioning catalog. They are useful when an
operator wants MalaClaw to install/render a team workspace, but they are not
turnkey Claude/Codex workflows and their third-party services must be
configured and tested by the operator.

## Architecture

```text
malaclaw.yaml
  ├─ project metadata
  ├─ optional packs/skills for provisioning
  └─ workflow
       ├─ stages / foreach steps
       ├─ loop groups
       ├─ inputs / outputs
       ├─ validators / validator_commands
       ├─ approvals / retries
       └─ runtime/model choices

malaclaw validate
  -> Zod schema parse
  -> owner/runtime/path semantic checks

malaclaw flow run
  -> load or initialize .malaclaw/flow/state.json
  -> render unit prompt
  -> dispatch to WorkerRuntime
  -> validate outputs
  -> append events and reports
  -> pause, retry, or continue
```

## Workflow Engine Modules

| Module | Responsibility |
| --- | --- |
| `src/lib/schema.ts` | Manifest and workflow Zod schemas. |
| `src/lib/workflow/engine.ts` | Scheduler, retries, approvals, revision loops, runtime dispatch. |
| `src/lib/workflow/state.ts` | Flow state, events, prompts, logs, checkpoints. |
| `src/lib/workflow/validators.ts` | Built-in artifact validators. |
| `src/lib/workflow/foreach.ts` | Foreach item expansion and output template resolution. |
| `src/lib/workflow/stop-condition.ts` | Bounded revision loop condition evaluation. |
| `src/lib/workflow/runtimes/` | WorkerRuntime implementations. |

## Worker Runtime Boundary

The engine sends a rendered prompt plus structured metadata to a runtime.

```text
Stage contract
  -> WorkerRuntime.runStage()
  -> files on disk
  -> StageRunResult
```

The runtime does not decide scheduling or approval policy. The engine does.

## File-Backed State

Every workflow project gets:

```text
.malaclaw/flow/
  state.json       # resumable flow state
  events.jsonl     # append-only event log
  prompts/         # rendered prompt per attempt
  logs/            # worker stdout/stderr/API responses
  checkpoints/     # prior concrete outputs before reruns
```

This is intentionally inspectable and git-friendly.

## Validators

The complete set of built-in validators is:

- `json_parseable`
- `jsonl_parseable`
- `non_empty_markdown`
- `required_output_exists`

`tests/validators-doc-sync.test.ts` asserts this list matches the runtime
registry exactly, so a validator can never be documented without existing.
Unknown validator names fail closed — a typo must not silently skip a gate.

`json_parseable` checks `.json` outputs and `jsonl_parseable` checks `.jsonl`
outputs; both ignore glob and unresolved-template paths.

`required_output_exists` enforces the rule that **a stage must produce at least
one declared artifact**. Concrete paths must exist. A `*` glob is checked only
when the stage declares no concrete output — otherwise validation would be
vacuous and a stage that wrote nothing at all would report success. A glob
declared beside a concrete output stays optional on purpose, because manifests
routinely declare things like `figures/*.svg` next to a required `.tex` and a
run with no figures is legitimate. Unresolved `{{item}}` templates are never
checked: they are substituted before a foreach step validates, so an unresolved
one means there is nothing meaningful to test.

## Structured artifact contracts

An output can carry a JSON Schema contract instead of just a path:

```yaml
outputs:
  - draft.md
  - path: reports/scorecard.json
    schema_ref: schemas/scorecard.schema.json
```

Both forms may be mixed freely. The object form also accepts
`allow_unchanged: true`, which is equivalent to listing that path in
`allow_unchanged_outputs`.

Behavior:

- **Preflight.** Every `schema_ref` must exist, parse, and compile *before* the
  first worker runs. A typo fails immediately rather than after an expensive
  stage finally produces the artifact.
- **After success.** The produced artifact is validated against its schema, and
  violations become ordinary validator findings — so they flow into the retry
  prompt through the existing feedback path, naming the exact JSON pointer:

  ```text
  json_schema: "reports/scorecard.json" /score must be <= 10 [schemas/scorecard.schema.json]
  ```
- **Dialects.** draft-07, 2019-09 and 2020-12 are all supported; the dialect is
  read from the schema's own `$schema`.
- **Foreach.** Contracts on templated outputs are resolved per item, so
  `reviews/{{item.id}}.json` is validated for each item separately.
- `schema_ref` is resolved inside the workspace only; absolute paths and `..`
  escapes are rejected.

The canonical manifest and workflow JSON Schemas are exported to `schemas/` by
`npm run schema:export` — that is the cross-language SDK contract. See
[docs/sdk.md](sdk.md) and [docs/workflow-ir.md](workflow-ir.md).

Stages may also declare external validators:

```yaml
validator_commands:
  - cmd: node
    args: [dist/cli.js, validate, research, .]
```

This is how LongWrite adds writing-domain checks without putting them into
MalaClaw.

### External validator contract

An external validator may speak either of two protocols.

**Legacy — exit code is the verdict.** Exit `0` to pass. On a non-zero exit,
each stdout/stderr line becomes a finding.

**Structured — final stdout line is JSON.** Everything before it is ignored, so
a validator can print progress freely:

```json
{"protocol":1,"pass":false,"findings":[
  {"code":"missing_evidence_locator",
   "message":"chapter-2 cites source-17 without an exact locator",
   "severity":"error","retryable":true,"artifact":"chapters/two.md"}]}
```

- `severity` is `error` (default), `warning`, or `info`. **Only `error` blocks a
  stage**; warnings and info still reach the operator and the retry prompt.
- `retryable: false` marks something re-running the worker cannot fix. The
  engine classifies those as a deterministic contract failure rather than an
  LLM contract failure, so the model is not sent into a pointless retry loop.

Both protocols fail closed. A structured response claiming `pass: true` while
exiting non-zero, or `pass: false` with no error-severity finding, is treated as
a failure — trusting either would silently skip a real gate.

Validator commands run **before** the built-ins, so a normalizer command can
materialize a derived artifact that `required_output_exists` then checks.

Findings are also available in structured form on `ValidatorReport.items`
(`{ code, message, severity, retryable, artifact?, source? }`) while
`findings[]` keeps carrying the same human-readable lines.

## Approvals

Approval gates are explicit:

```yaml
requires_human_approval: true
```

The flow pauses and records pending approvals. The user can inspect and approve:

```bash
malaclaw flow report
malaclaw flow approve <approval-id>
malaclaw flow review --batch
```

## Runtime Dispatch

Runtime selection is resolved per unit:

```text
stage.runtime
  -> stage.model_tier.runtime
  -> workflow.runtime_policy.primary
  -> CLI --runtime fallback
```

Registered WorkerRuntimes:

- `dry-run`
- `script`
- `claude-code`
- `codex`
- `openai-compatible`
- `openai-api`

## Provisioning Adapters

Provisioning is still supported, but separate from the durable-flow examples.

```text
malaclaw install
  -> resolve packs/teams/agents/skills
  -> render workspace files
  -> dispatch to adapter
```

Adapters:

- `openclaw`: patch OpenClaw config and create agent workspaces,
- `claude-code`: write `CLAUDE.md`,
- `codex`: write `AGENTS.md`,
- `clawteam`: write `team.toml` and spawn catalog.

Provisioning state is tracked through `malaclaw.lock`, `~/.malaclaw/runtime.json`,
and optional runtime telemetry.

## LongWrite Integration

LongWrite compiles writing modes into MalaClaw workflows.

LongWrite owns:

- writing modes,
- research artifacts,
- citation and source validation,
- writing-specific reports.

MalaClaw owns:

- workflow scheduling,
- runtime dispatch,
- approvals,
- retries,
- artifact contract checks.

This is the intended boundary for other product layers too.
