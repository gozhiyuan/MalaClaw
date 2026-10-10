# Authoring SDK

A typed way to author the same execution IR that `malaclaw.yaml` already
expresses. The SDK is an **authoring layer only** — it emits canonical YAML and
validates through the same strict Zod schemas the engine uses. There is no
second execution path and no second schema.

```text
Hand-written YAML ─┐
TypeScript SDK ────┼──►  malaclaw.yaml  ──►  strict engine validation
Domain compiler ───┘      (the IR)
```

## Authoring a workflow

For a small tested extension, start with
[`checked-report`](../examples/workflows/checked-report/workflow.ts).
`artifactStage` derives `reads` from input/skill/image/schema paths and derives
`owns`/`writes` from outputs; it defaults to transactional `mutation` work.
Explicit `additionalReads` and `additionalWrites` cover transitive scripts,
caches, normalization backups and other effects. It does not discover them.

Modules can opt into concrete `artifacts: { inputs, outputs }` ports.
`composeModules({ externalInputs, modules: [moduleInstance(module, options)] })`
checks ordered producers, promised outputs and schema identities before emitting
ordinary IR. Untyped external inputs cannot satisfy typed ports. Wildcard,
conditional, disabled/skippable or dynamic modules require ordinary composition
and engine validation; the checker never promises their outputs unconditionally.
Schema identity is not structural JSON-schema compatibility. Existing SDK
builders, module composition and generated manifests are unchanged unless the
new helpers are selected.

```typescript
// workflow.ts
import {
  defineWorkflow, agentStage, humanReview, scriptStage, foreachStage, step,
} from "malaclaw/sdk";

export default defineWorkflow({
  id: "repository-report",
  name: "Repository Report",
  stages: [
    agentStage({
      id: "analyze",
      owner: "architect",
      runtime: "codex",
      outputs: ["reports/architecture.json", "outline.json"],
      validators: ["json_parseable"],
      retry: 3,
    }),
    humanReview({
      id: "approve_analysis",
      owner: "pm",
      inputs: ["reports/architecture.json"],
    }),
    foreachStage({
      id: "draft_sections",
      foreach: "outline.sections",
      item_name: "section",
      max_parallel: 2,
      steps: [step({ id: "draft", owner: "writer", outputs: ["chapters/{{section.id}}.md"] })],
    }),
    scriptStage({
      id: "publish",
      owner: "pm",
      command: ["node", "scripts/publish.mjs"],
      outputs: ["build/report.pdf"],
    }),
  ],
});
```

Compile it:

```bash
malaclaw compile workflow.ts --output malaclaw.yaml
malaclaw validate
malaclaw flow run --runtime dry-run
```

## Builders

| Builder | Produces |
| --- | --- |
| `stage()` | A normal stage. `type` stays implicit, matching hand-written YAML. |
| `agentStage()` | A stage run by a harness or API runtime. |
| `scriptStage()` | `runtime: script` — the declared command owns the artifact. |
| `remoteJobStage()` | `runtime: remote-job` — durable adapter submit/poll/collect. |
| `humanReview()` | Sets `requires_human_approval: true`. |
| `foreachStage()` | A foreach item pipeline; `steps` built with `step()`. |
| `loopStage()` | A bounded loop group; `max_rounds` is required. |
| `actionDispatchStage()` | An allowlisted dispatch against `tool_catalog`. |
| `action()` | A `tool_catalog` entry. |

Ergonomic shorthands: `retry: 3` becomes `{ max_attempts: 3 }`, and
`command: ["node", "x.mjs"]` becomes `{ cmd: "node", args: ["x.mjs"] }`.

`scriptStage`, `remoteJobStage` and `humanReview` supply a default `owner`
(`automation` / `reviewer`) for brevity. Those owners must still exist in the
project's teams — `malaclaw validate` checks owners, and the SDK does not
weaken that.

## Guarantees

1. **Nothing bypasses validation.** `defineWorkflow()` runs `WorkflowDef.parse()`
   and throws on failure, so an authoring mistake surfaces at compile time
   instead of mid-run after provider spend. Unknown keys fail loudly — the IR
   schemas are `.strict()` precisely so a typo like `maxParallel` cannot
   silently drop a real setting.
2. **The project id never enters the IR.** `WorkflowDef` is strict and has no
   `id` field; `defineWorkflow({ id })` sets the *project* id used when a full
   manifest is emitted.
3. **Emitted YAML is minimal.** The emitter writes the authored form, not the
   fully default-applied IR, so generated manifests stay readable and diffable.
4. **Emission is self-checking.** After stringifying, the emitter re-parses its
   own output and compares the structural workflow hash. It refuses to return
   text that would execute differently from what it validated.
5. **Parity is tested.** `tests/sdk-golden.test.ts` builds
   `tests/fixtures/sdk/modular-report.yaml` through the SDK and asserts an
   identical default-applied IR and identical workflow hash.

## `malaclaw compile`

```bash
malaclaw compile <source> [--output <path>] [--workflow-only] [--force] [--quiet]
```

- Requires Node.js 22+, which strips TypeScript types natively. `.mjs`/`.js`
  authoring files work on any supported Node.
- The source must export a `defineWorkflow()` result as its default export (or
  as a named `workflow` export). A raw object is rejected — emitting something
  unvalidated would defeat the purpose.
- Without `--output`, YAML goes to stdout, so redirection works.
- **Compiling executes the file** in the CLI process with your full
  permissions. The command says so on every non-quiet run. Only compile
  authoring code you trust.
- **Compiling never starts a workflow**, touches flow state, or spends budget.
  Running stays a separate, explicit `malaclaw flow run`.
- Output is stamped with a generation banner. Compile refuses to overwrite a
  file lacking that banner unless `--force` is passed, so a hand-authored
  `malaclaw.yaml` is never silently clobbered.

## Publication status

The SDK ships **inside** this package as `malaclaw/sdk`. It is intentionally
not yet published as a standalone `@malaclaw/sdk`, and this repository is
deliberately not restructured into workspaces yet.

Release sequence:

1. Ship the internal SDK behind package exports. ← current state
2. Use it in at least one internal starter.
3. Adopt it on a MrMaLiang branch and prove golden-IR parity.
4. Publish `@malaclaw/sdk` only after two golden-IR cycles.

Until then, treat the surface as stable-but-internal: it is covered by tests
and by the IR compatibility corpus, but it is versioned with the CLI rather
than independently. See [docs/workflow-ir.md](workflow-ir.md) for the IR
version policy.
