# Using This Repo

This repo contains both the MalaClaw workflow runtime and the older
team/provisioning catalog.

Use the workflow runtime when you want to run a stage-based project. Use
provisioning when you want to render teams into OpenClaw, Claude Code, Codex, or
ClawTeam workspaces.

## Install the CLI

```bash
npm install
npm run build
npm link
```

Or use `node dist/cli.js` directly.

## Main Path: Workflow Projects

A workflow project is any directory with `malaclaw.yaml` and a `workflow:`
block.

```bash
cd /path/to/project
malaclaw validate
malaclaw flow run --runtime dry-run
malaclaw flow status
```

If the flow pauses:

```bash
malaclaw flow report
malaclaw flow approve <approval-id>
malaclaw flow continue
```

If the flow reports a blocker:

```bash
cat reports/*-blocker.md
```

Fix the issue, then run:

```bash
malaclaw flow continue
```

## Runtime Checks

Before real model runs:

```bash
malaclaw flow runtimes
malaclaw flow smoke-runtime --runtime dry-run --cleanup
malaclaw flow smoke-runtime --runtime codex --cleanup
```

Use smoke reports as evidence for runtime availability and failure modes.

## LongWrite Projects

LongWrite creates MalaClaw workflow projects:

```text
longwrite init
  -> longwrite.yaml
  -> malaclaw.yaml
  -> templates/
  -> malaclaw flow run
```

In that setup, LongWrite owns writing-specific validation and artifacts.
MalaClaw owns workflow execution.

## Provisioning Path

For team/workspace provisioning:

```bash
malaclaw init
malaclaw install --dry-run
malaclaw install
malaclaw doctor
```

Top-level `runtime:` selects the provisioning adapter:

```yaml
runtime: openclaw
runtime: claude-code
runtime: codex
runtime: clawteam
```

This is separate from workflow-stage `runtime:` fields.

## Legacy OpenClaw provisioning catalog

The starter catalog remains useful for existing OpenClaw-oriented provisioning
projects. It creates teams/packs and records required third-party skills and
services; it does **not** create a tested, durable Claude/Codex workflow.

For new workflow projects, start with [`examples/`](../examples/) instead.
Use a starter only when you specifically want its team/workspace topology:

```bash
malaclaw starter list
malaclaw starter suggest "research workflow"
malaclaw starter init default-managed ./my-project
```

Starter projects focus on teams/packs and do not include a durable `workflow:`
block by default. Treat listed APIs and installable skills as operator setup
requirements, not bundled integrations.

## OpenClaw Adapter

OpenClaw remains supported:

- `malaclaw install` can patch `~/.openclaw/openclaw.json`,
- `skills/malaclaw-cook/` can guide an OpenClaw-first user,
- native OpenClaw agents and skills can be discovered and attached.

This is an adapter path, not the only way to use MalaClaw.

## Dashboard

```bash
malaclaw dashboard
```

The dashboard reads project manifests, lockfiles, telemetry, and starter
metadata. It is useful for inspecting provisioned projects and active flow
runs. Product-specific tabs are dashboard extensions; LongWrite is bundled as
the first alpha extension. The LongWrite extension reads a writing workspace,
summarizes `longwrite.yaml`, the compiled `malaclaw.yaml`, runtime/model policy,
review cadence, flow status, token/cost telemetry, command hints, recent worker
logs, and dashboard-launched run output. It can start one LongWrite run per
workspace, reject duplicate runs, edit the stable `longwrite.yaml`
project/research/review fields through LongWrite's config validator, sync
derived LongWrite files, approve pending LongWrite gates, and generate
`reports/human-review-packet.md`, then links into the Flow monitor for deeper
logs and events. The LongWrite workflow graph panel visualizes compiled stages
and can save advanced per-stage runtime/model/approval overrides to
`malaclaw.yaml`; rerun `longwrite sync` to regenerate from the stable
`longwrite.yaml` source of truth.

Dashboard extension code is isolated from the core shell:

```text
dashboard/server/extensions/<id>/
dashboard/src/extensions/generated.tsx
```

Core dashboard code consumes generic extension registries and should not import
downstream product routes directly. The client registry is generated at
dashboard build time so MalaClaw can build standalone while still including
local product tabs when sibling checkouts are present.

For the LongWrite alpha extension, the React page source is owned by the
LongWrite repo at:

```text
../MrMaLiang/packages/longwrite/dashboard-extension/client/
```

Server-side product routes are loaded from installed modules or filesystem
paths:

```bash
export MALACLAW_DASHBOARD_SERVER_EXTENSIONS="/path/to/MrMaLiang/packages/longwrite/dashboard-extension/dist/server/index.js"
malaclaw dashboard
```

The loaded module must export `createDashboardServerExtension(host)` or a
default factory. The `host` object exposes the generic dashboard capabilities an
extension is allowed to use: flow state, approvals, usage summaries, and log
directory resolution.
