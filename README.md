# MalaClaw

## Agent skills

For Claude Code, install the `malaclaw-skills` plugin from this repository. For
Codex, Cursor, and compatible skill clients: `npx skills add gozhiyuan/MalaClaw`.
The first-party instruction packages cover workflow selection, workflow design,
validators, flow operations, and bounded research delegation. A workflow's
`skills: [skills/.../SKILL.md]` field injects that document into a worker prompt;
it never grants tools or runs code. Tool access remains an explicit
`allowed_tools`/runtime contract. `templates/skills/` is separate: it contains
legacy provisioning metadata for OpenClaw-oriented external skills.

MalaClaw is a workflow and runtime control plane for long-running multi-agent
projects.

It turns a project-local `malaclaw.yaml` into a resumable flow with file-backed
state, approval gates, validators, bounded retries, foreach fanout, loop
groups, and pluggable workers such as Claude Code, Codex, deterministic
scripts, and OpenAI-compatible chat servers.

The first flagship application is
[MrMaLiang](https://github.com/gozhiyuan/MrMaLiang): an evidence-first monorepo
for long-form writing and computational research whose public `maliang` CLI
compiles a project into a `malaclaw.yaml` workflow and delegates all durable
execution to MalaClaw. Its internal components — LongWrite (writing) and
LongExperiment (controlled experiments) — use MalaClaw for orchestration and
worker runtime dispatch.

## What It Is

MalaClaw has two related surfaces:

| Surface | Purpose |
| --- | --- |
| Workflow engine | Runs `workflow:` stages with state, retries, approvals, validators, foreach parallelism, revision loops, loop groups, and runtime dispatch. |
| Project provisioners | Render agent/team workspaces for OpenClaw, Claude Code, Codex, and ClawTeam. This is useful, but no longer the only product center. |

This split matters:

- **Worker runtimes** execute workflow units: `dry-run`, `script`,
  `claude-code`, `codex`, `openai-compatible`, `openai-api`.
- **Provisioning runtimes** install/render team workspaces: `openclaw`,
  `claude-code`, `codex`, `clawteam`.

OpenClaw support remains a first-class adapter, but MalaClaw is now broader than
an OpenClaw installer.

## Why use MalaClaw

MalaClaw sits **above** an agent harness; it does not try to replace the
judgment, code-editing, or tool-use abilities of Codex, Claude Code, Kimi-style
swarm harnesses, or a role-oriented framework such as CrewAI. It makes their
work a bounded, resumable, and inspectable part of a larger project.

| Approach | Best when | Choose MalaClaw when |
| --- | --- | --- |
| A direct Codex or Claude Code session | One person is interactively solving a bounded coding or analysis task. | The task has multiple dependent stages, needs a durable restart point, or needs explicit checks before a result is accepted. |
| A native multi-agent/swarm harness (including Kimi-style swarms) | Fast, open-ended exploration and synthesis inside a single harness session. | Delegated work must fit a declared stage boundary with persisted prompts, logs, artifacts, quotas, cancellation, and review gates. MalaClaw can run the harness as the worker for that stage. |
| CrewAI or another agent-framework application | You are building an application whose agents, tools, and control loop live in that framework's process. | You need a project-local YAML contract, CLI-harness workers, deterministic scripts, external batch/GPU jobs, and durable file-backed state independent of one framework process. |
| MalaClaw | A long-running project needs model judgment *and* deterministic operational controls. | Use it for reviewed research programs, release pipelines, migrations, audits, and remote experiments where retries, lineage, approval, and restart behavior matter. |

In practical terms, let a harness decide an intellectual move; let MalaClaw
decide whether that move is allowed to run, what it may consume or produce, how
it is validated, and how it resumes after interruption. A workflow can mix
agentic stages with ordinary scripts and `remote-job` adapters, so the weakest
link does not become an untracked shell session.

### When not to use it

Do not add MalaClaw just to run one interactive prompt or a short local script.
Start with Codex, Claude Code, or your usual tool when there is no meaningful
state, approval, validation, or recovery boundary. Introduce MalaClaw when the
work becomes a project that another operator must be able to inspect, pause,
resume, or trust.

## Feature Highlights

| Area | What it gives you |
| --- | --- |
| Workflow manifests | Declarative `workflow:` stages with owners, inputs, outputs, tools, validators, approvals, foreach item pipelines, loop groups, and runtime/model overrides. |
| Flow engine | Resumable execution with `.malaclaw/flow/state.json`, event logs, checkpoints, retry handling, approval queues, and blocker reports. |
| Worker runtimes | `dry-run`, `script`, `claude-code`, `codex`, `openai-compatible`/`openai-api`, `ollama`, `anthropic-api`, `gemini-api`, and `remote-job`. |
| Remote jobs & supervision | `remote-job` bridges workspace-owned external adapters; `flow supervise` retries blockers with backoff and polls approvals (never auto-approves); `flow operator-brief` prints a provider-neutral status brief. |
| Runtime checks | `malaclaw flow runtimes` checks worker availability without spending model quota. |
| Runtime smoke/eval | `malaclaw flow smoke-runtime --runtime <id>` runs a one-stage workflow and writes a Markdown report. |
| Deterministic tools | `script` stages run structured commands without shell interpolation. |
| Project adapters | Optional install/provisioning into OpenClaw, Claude Code, Codex, and ClawTeam workspaces. |
| Legacy provisioning catalog | Reusable OpenClaw team/pack templates, starter cards, skill targeting, topology guidance, and telemetry. |

## Quick Start

```bash
npm install
npm run build
npm test

# Optional dashboard assets for source checkout or npm publishing:
cd dashboard
npm install
npm run build
npm test
```

## Distribution

MalaClaw is currently distributed from source checkouts and verified `npm pack`
tarballs; it is not published to the public npm registry. `npm run
smoke:package` installs the packed artifact and, when the sibling MrMaLiang
checkout is present, packs LongWrite and its shared research-protocol dependency
locally as well. This keeps release verification independent of unpublished
registry packages.

Check worker runtime availability:

```bash
node dist/cli.js flow runtimes
node dist/cli.js flow runtimes --runtime codex
```

Run no-cost and real-runtime smoke checks:

```bash
node dist/cli.js flow smoke-runtime --runtime dry-run --cleanup
node dist/cli.js flow smoke-runtime --runtime codex --cleanup
```

The smoke command writes reports like:

```text
reports/runtime-smoke-codex-<timestamp>.md
```

## Current workflow examples

Start new Claude Code/Codex projects from the durable-flow examples in
[`examples/`](./examples/), not from the older team-provisioning cards. The
examples are safe to validate and dry-run first, then you select a live harness
only after inspecting the resulting flow contract:

```bash
cp -R examples/workflows/repository-survey /tmp/repository-survey
cd /tmp/repository-survey
malaclaw validate
malaclaw flow run --runtime dry-run
malaclaw flow run --reset --runtime codex       # or --runtime claude-code
```

Available examples cover a reviewed repository survey, a reviewed code-change
pipeline, a bounded harness-native research crew, and typed SDK/module
composition. See [`examples/README.md`](./examples/README.md) for their
contracts and safety notes.

## Minimal workflow

Add a `workflow:` block to `malaclaw.yaml`:

```yaml
version: 1
runtime: codex
project:
  id: mini-survey
  name: Mini Survey
workflow:
  runtime_policy:
    primary: dry-run
  stages:
    - id: outline
      owner: writer
      outputs:
        - outline.md
      validators:
        - required_output_exists
        - non_empty_markdown
      requires_human_approval: true
    - id: draft
      owner: writer
      inputs:
        - outline.md
      outputs:
        - draft.md
      runtime: codex
      validators:
        - required_output_exists
        - non_empty_markdown
```

Run it:

```bash
malaclaw validate
malaclaw flow run --runtime dry-run
malaclaw flow status
malaclaw flow approve approve-outline-001
malaclaw flow run --runtime codex
```

## Worker Runtimes

| Runtime | Use When | Notes |
| --- | --- | --- |
| `dry-run` | Tests, CI, contract checks | Writes placeholder artifacts; no model cost. |
| `script` | Deterministic tools and data preparation | Runs structured `cmd` + `args`; no shell interpolation. |
| `claude-code` | Real Claude Code headless work | Uses `claude -p`; model comes from stage `model:` or Claude CLI default. |
| `codex` | Real Codex headless work | Uses `codex exec`; suitable for file-editing stages. |
| `openai-compatible` | Cheap/local single-output text stages | Calls `/chat/completions`; writes one response into one concrete output. Can expose one declared stage `command` as a tool. |
| `openai-api` | Alias for hosted OpenAI-compatible use | Uses the same runtime implementation as `openai-compatible`. |
| `ollama` | Free local single-output text stages | `openai-compatible` preset for `http://127.0.0.1:11434/v1`. |
| `anthropic-api` | Hosted Claude single-output text stages | Anthropic Messages API; needs `ANTHROPIC_API_KEY`. |
| `gemini-api` | Hosted Gemini single-output text stages | `generateContent` API; needs `GEMINI_API_KEY`. |
| `remote-job` | Long-running external jobs (remote GPUs, batch queues) | Bridges to a workspace-owned adapter via one JSON request/response (`submit`/`status`/`collect`/`cancel`); the engine owns the persisted job handle, and provider credentials never enter state or telemetry. |

API runtime environment variables:

```bash
# openai-compatible / openai-api
export MALACLAW_OPENAI_BASE_URL=http://127.0.0.1:11434/v1
export MALACLAW_OPENAI_API_KEY=...
export MALACLAW_OPENAI_MODEL=...

# ollama alias
export MALACLAW_OLLAMA_BASE_URL=http://127.0.0.1:11434/v1
export MALACLAW_OLLAMA_MODEL=llama3.1:8b

# anthropic-api / gemini-api
export MALACLAW_ANTHROPIC_API_KEY=...   # or ANTHROPIC_API_KEY
export MALACLAW_ANTHROPIC_MODEL=claude-sonnet-5
export MALACLAW_GEMINI_API_KEY=...      # or GEMINI_API_KEY / GOOGLE_API_KEY
export MALACLAW_GEMINI_MODEL=gemini-2.5-flash
```

For local servers, `MALACLAW_OPENAI_API_KEY` is optional when the base URL is
localhost. See [docs/workflow-runtime.md](./docs/workflow-runtime.md) for
choosing between single-shot API runtimes and agentic CLI harnesses, model
tiers, budget approval gates, and the runtime capability rules that constrain
workflow YAML fields such as `outputs`, `command`, `allowed_tools`, and
`skills`.

## Optional provisioning adapters

Set top-level `runtime:` when you want MalaClaw to render/install team
workspaces:

| Runtime | Manifest Value | Install Result |
| --- | --- | --- |
| OpenClaw | `openclaw` | Patches `~/.openclaw/openclaw.json` and creates agent workspaces. |
| Claude Code | `claude-code` | Generates `CLAUDE.md` for managed workspaces. |
| Codex | `codex` | Generates `AGENTS.md` for managed workspaces. |
| ClawTeam | `clawteam` | Exports `team.toml` and a spawn catalog. |

Example:

```yaml
version: 1
runtime: claude-code
packs:
  - id: dev-company
```

Then:

```bash
malaclaw install --dry-run
malaclaw install
```

## MrMaLiang Relationship

[MrMaLiang](https://github.com/gozhiyuan/MrMaLiang) is the application layer;
MalaClaw is the runtime layer. Its public `maliang` CLI compiles a project into a
`malaclaw.yaml` workflow and hands execution to MalaClaw. LongWrite (writing) and
LongExperiment (controlled experiments) are its internal components.

```text
MrMaLiang project (paper.survey / paper.empirical / novel / technical-book)
  -> maliang init
  -> longwrite.yaml + malaclaw.yaml
  -> malaclaw validate
  -> malaclaw flow run
  -> artifacts, reviews, reports, approvals
```

MalaClaw deliberately does not own application-specific concepts such as citation
plans, novel bibles, manuscript validation, or experiment audits. It owns generic
workflow execution: state, retries, approvals, validators, loops, and runtime
dispatch.

For MrMaLiang's full manual research flagship — installation, dashboard setup,
worker credentials, optional research/image API keys, approvals, quota
supervision, and release artifacts — see the Agentic Survey Flagship Guide in the
[MrMaLiang](https://github.com/gozhiyuan/MrMaLiang) repository.

## Useful Commands

```bash
# workflow engine
malaclaw validate
malaclaw flow run
malaclaw flow status
malaclaw flow approve <approval-id>
malaclaw flow report
malaclaw flow review --batch
malaclaw flow continue
malaclaw flow reopen <stage-id>
malaclaw flow operator-brief
malaclaw flow supervise
malaclaw flow runtimes
malaclaw flow smoke-runtime --runtime codex

# project provisioning
malaclaw init
malaclaw install --dry-run
malaclaw install
malaclaw diff
malaclaw doctor

# legacy OpenClaw provisioning catalog
malaclaw starter list
malaclaw starter suggest "<idea>"
malaclaw starter init <id> <dir>
malaclaw team show <id>
malaclaw agent show <id>
malaclaw skill show <id>

# dashboard
malaclaw dashboard
```

The dashboard binds to `127.0.0.1` by default. Use `--host 0.0.0.0` only when
you intentionally want LAN access, and pair it with `--auth-token <token>` when
other machines can reach the port.

The dashboard includes a Flow monitor for active workflow runs and supports
product-specific extensions. MrMaLiang's LongWrite component is the first alpha
extension, but it is not a core dashboard dependency: it owns its routes and
product tab under `MrMaLiang/packages/longwrite/dashboard-extension`.

When the MalaClaw dashboard is built from a checkout that has
`../MrMaLiang`, the LongWrite client tab is included in the built
dashboard. Standalone MalaClaw builds omit downstream client tabs and still
serve the core Flow monitor. Server-side extension routes are loaded at runtime
from installed modules or local files with `MALACLAW_DASHBOARD_SERVER_EXTENSIONS`
or `~/.malaclaw/dashboard.yaml`:

```yaml
dashboard:
  server_extensions:
    - /path/to/MrMaLiang/packages/longwrite/dashboard-extension/dist/server/index.js
```

```bash
export MALACLAW_DASHBOARD_SERVER_EXTENSIONS="/path/to/MrMaLiang/packages/longwrite/dashboard-extension/dist/server/index.js"
malaclaw dashboard-extensions doctor
malaclaw dashboard
```

## Repository Layout

```text
src/lib/workflow/          # workflow engine, state, validators, runtime dispatch
src/lib/workflow/runtimes/ # dry-run, script, claude-code, codex, OpenAI-compatible
src/lib/adapters/          # install/provisioning adapters
templates/                 # reusable agents, teams, and skill metadata
examples/                  # current durable Claude Code/Codex workflow examples
packs/                     # legacy-compatible OpenClaw team bundles
starters/                  # legacy-compatible OpenClaw provisioning starters
demo-projects/             # legacy catalog cards; third-party setup required
skills/                    # installable operator and workflow instruction packages
dashboard/                 # optional web dashboard
docs/                      # current docs and archived implementation plans
```

## Status

Shipped in the 1.x line. Implemented:

- strict workflow schema and semantic validation,
- file-backed flow state and event logs,
- ordered stages and foreach item pipelines,
- approval gates and batch review,
- retries, blocker reports, and validation reports,
- bounded revision loops with `max_rounds` + `stop_when`,
- multi-stage loop groups such as `review -> route -> revise -> rebuild`,
- real worker runtimes for Claude Code and Codex,
- deterministic `script` runtime,
- OpenAI-compatible single-output runtime,
- hosted API runtimes (`anthropic-api`, `gemini-api`, `ollama`),
- `remote-job` runtime bridge for external adapters,
- flow supervision with backoff plus a provider-neutral operator brief,
- runtime smoke/eval reports.

Still intentionally out of scope for now:

- arbitrary DAG scheduling,
- automatic OS scheduler installation,
- policy-based auto-approval,
- full dollar-cost budgeting (subscription quota remains provider-owned),
- UI-first workflow authoring.

## Documentation

- [docs/getting-started.md](./docs/getting-started.md)
- [examples/README.md](./examples/README.md)
- [docs/workflow-runtime.md](./docs/workflow-runtime.md)
- [docs/patterns/operator-goal-loop.md](./docs/patterns/operator-goal-loop.md)
- [docs/local-development.md](./docs/local-development.md)
- [docs/repo-workflow.md](./docs/repo-workflow.md)
- [docs/how-it-works.md](./docs/how-it-works.md)
- [docs/remote-access.md](./docs/remote-access.md)
- [CONTRIBUTING.md](./CONTRIBUTING.md)

## Reference Work

- [OpenClaw](https://github.com/openclaw/openclaw)
- [antfarm](https://github.com/snarktank/antfarm)
- [awesome-openclaw-usecases](https://github.com/hesamsheikh/awesome-openclaw-usecases)
- [awesome-openclaw-skills](https://github.com/VoltAgent/awesome-openclaw-skills)
