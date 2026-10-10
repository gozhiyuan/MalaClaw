# MalaClaw agent guide

`AGENTS.md` is the single source of truth for every coding harness in this
repository. `CLAUDE.md` is only a pointer here.

## Product and architectural boundary

MalaClaw is a durable execution control plane for long-running, multi-agent
projects. It turns a project-local `malaclaw.yaml` into a resumable flow with
file-backed state, approval gates, validators, bounded retries, loops, fanout,
and worker-runtime dispatch.

The transactional execution-store adapter and attempt protocol are currently
under qualification, not selected by the public engine. The existing task
contract cycle has an internal accepted-backend qualification hook, not a public
backend switch or complete-run integration. Treat them as a replacement
boundary in progress, never a second scheduler or independently authoritative
dual-write store. Activation requires versioned backend selection, artifact
acceptance/recovery, budget and approval integration, and migration tests.
Run/control entry points delegate to `FlowPersistence`'s file repository.
`TransactionalFlowPersistence` is a qualified component sharing ExecutionStore,
not independent permission to select SQL for a public run or legacy workspace.
Run/control helpers now support an asynchronous persistence qualification scope.
The public engine binds its file repository through that scope. Foreign roots,
late callbacks and mixed-authority legacy execution fail closed; this is not
public SQL backend selection. Do not bypass its guards to activate only part
of transactional execution.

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
- `dashboard/` is an optional Fastify + React observer/control surface. It must
  remain usable without MrMaLiang or another downstream extension.

Do not move application-specific scientific, citation, or manuscript rules into
MalaClaw. MrMaLiang is an application layer that consumes this runtime.

## Durable contracts

- Preserve the normal remote-job lifecycle: `submit`, `status`, `collect`, and
  `cancel`. The engine persists the provider handle and must be able to resume
  a job after restart.
- Remote submission intent is saved before invoking an adapter. An unresolved
  intent must survive recovery/retry and cannot be cleared by reset, reopen or
  simulation. Use the shared remote-reconciliation service after explicit
  provider inspection; never infer non-submission from a missing local receipt.
- Use structured script commands (`cmd` and `args`); do not introduce shell
  interpolation for workflow commands.
- Stage IDs and emitted IR are compatibility contracts. Protect SDK/compiler
  changes with golden manifests and structural validation.
- Use existing path, loader, and resolver helpers. Do not construct workflow
  state paths by hand.
- Keep worker capability declarations, output contracts, validator findings,
  approval records, and retry behavior explicit and fail closed.
- A crew/harness delegation feature must remain bounded, catalog-driven,
  inspectable, cancellable, and resumable at persisted-unit granularity.

## Repository map

```text
src/                       TypeScript CLI, schema, SDK, engine, runtimes
templates/scaffold/        SDK workflow/module/validator/Python scaffolds
dashboard/                 Optional Fastify server and React control surface
python/                    Schema-derived Python authoring SDK
skills/                    Workflow instruction packages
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
