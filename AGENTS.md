# MalaClaw agent guide

`AGENTS.md` is the single source of truth for every coding harness in this
repository. `CLAUDE.md` is only a pointer here.

## Product and architectural boundary

MalaClaw is a durable execution control plane for long-running, multi-agent
projects. It turns a project-local `malaclaw.yaml` into a resumable flow with
file-backed state, approval gates, validators, bounded retries, loops, fanout,
and worker-runtime dispatch. It also provides optional project provisioners for
OpenClaw, Claude Code, Codex, and ClawTeam.

Keep `malaclaw.yaml` as the canonical workflow IR. Do not add a competing
scheduler, state store, or detached execution path. A harness worker makes an
intellectual judgment; scripts enforce schemas, provenance, limits, artifacts,
and release gates. MalaClaw orchestrates Codex, Claude Code, scripts, and
remote-job adapters; it does not replace those workers.

The public boundaries are:

- `src/lib/schema.ts` is the canonical Zod definition of manifest/IR shapes.
- `src/lib/workflow/` owns validation, state, supervision, approvals,
  scheduling, and runtime dispatch.
- `src/lib/workflow/runtimes/` owns the `WorkerRuntime` implementations.
- `src/sdk/` is the typed authoring surface; emit schema-valid YAML only.
- `src/lib/adapters/` owns optional workspace provisioning, not flow execution.
- `dashboard/` is an optional Fastify + React observer/control surface. It must
  remain usable without MrMaLiang or another downstream extension.

Do not move application-specific scientific, citation, or manuscript rules into
MalaClaw. MrMaLiang is an application layer that consumes this runtime.

## Durable contracts

- Preserve the normal remote-job lifecycle: `submit`, `status`, `collect`, and
  `cancel`. The engine persists the provider handle and must be able to resume
  a job after restart.
- Use structured script commands (`cmd` and `args`); do not introduce shell
  interpolation for workflow commands.
- Stage IDs and emitted IR are compatibility contracts. Protect SDK/compiler
  changes with golden manifests and structural validation.
- `malaclaw.lock` is generated state; never hand-edit it.
- Use existing path, loader, resolver, and adapter helpers. Do not construct
  managed agent IDs or template paths by hand.
- Keep worker capability declarations, output contracts, validator findings,
  approval records, and retry behavior explicit and fail closed.
- A crew/harness delegation feature must remain bounded, catalog-driven,
  inspectable, cancellable, and resumable at persisted-unit granularity.

## Repository map

```text
src/                       TypeScript CLI, schema, SDK, engine, runtimes
templates/ packs/ starters/ Reusable agent/team/skill and starter definitions
dashboard/                 Optional Fastify server and React control surface
python/                    Schema-derived Python authoring SDK
skills/                    Installable operator and workflow skills
tests/                     Engine, SDK, and integration regression tests
docs/                      Operator and architecture documentation
```

Dashboard server routes must use the service boundary rather than exposing
arbitrary filesystem paths. Downstream dashboard extensions are optional and
must not break core navigation when absent.

## Development and verification

Use Node.js 22+.

```bash
npm install
npm run build
npm test
git diff --check

cd dashboard
npm install
npm run build
npm test
```

For the Python SDK, use an isolated supported environment rather than the
machine's global Python:

```bash
uv run --project python --python 3.12 --with pytest \
  python -m pytest python/tests -v
```

Run the narrowest relevant tests during development, then the applicable gates
above before handing off engine, dashboard, SDK, CLI, schema, public template,
or runtime behavior. Build before CLI behavior tests because the CLI executes
from `dist/`. Keep network/provider tests fake or explicitly opt-in.

## Security, privacy, and repository hygiene

- Never expose credentials, prompts, artifact bodies, private reasoning, or
  sensitive content through telemetry, dashboard views, event streams, or
  committed fixtures by default.
- Keep dashboard loopback-only by default. Non-loopback access requires an
  explicit host/authentication decision.
- Do not commit `.env` files, provider tokens, `node_modules/`, `dist/`,
  `.malaclaw/` flow state, generated package build output, or experiment data.
- Preserve a dirty worktree unless the requested change owns the affected
  files. Never reset or discard unrelated work.
- Update tests and operator documentation whenever public behavior changes.
