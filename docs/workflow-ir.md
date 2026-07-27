# Workflow IR and Version Policy

`malaclaw.yaml`'s `workflow:` block is the canonical, language-neutral
**execution IR**. Everything that authors a workflow — hand-written YAML, the
TypeScript SDK, the Python SDK, or a domain compiler such as MrMaLiang —
produces this same shape, and the engine validates it strictly:

```text
Hand-written YAML ─┐
TypeScript SDK ────┤
Python SDK ────────┼──►  malaclaw.yaml  ──►  strict engine validation
Domain compiler ───┘      (the IR)
```

Because the IR is the contract between authoring layers and a *durable*
engine, changes to it have to be explicit about what happens to flows that are
already running.

## `ir_version`

```yaml
workflow:
  ir_version: 1
  stages: [...]
```

`ir_version` declares which generation of the IR a manifest targets. It is
additive and defaults to `1`, so every manifest written before the field
existed remains valid and unchanged.

The engine records it in `.malaclaw/flow/state.json` as `irVersion`.

### Why it is excluded from `workflowHash()`

`workflowHash()` detects "the manifest changed since this flow started". Two
fields are deliberately excluded from it:

| Field | Why excluded |
| --- | --- |
| `run_limits` | Operational guardrails. Raising a limit to unblock a paused run must not force `--reset`, which would discard completed-unit state. |
| `ir_version` | Additive field. Folding it in would change the hash of every manifest that never declared it, forcing `--reset` on every in-flight run purely because the engine gained a version marker. |

An `ir_version` mismatch is instead checked directly against
`FlowState.irVersion`, and produces a specific message rather than the generic
"definition changed" one. It is checked *before* the structural hash, so the
operator sees the categorically more serious problem first.

## Which recovery action does a change require?

| Change | Action | Why |
| --- | --- | --- |
| Raise/lower `run_limits` | resume | Excluded from the hash; guardrails only. |
| Add a new top-level stage at the end | `migrate` | Existing unit records keep their meaning; only new stages gain pending state. |
| Add an optional validator to a *future* stage | `migrate` | No completed unit is reinterpreted. |
| Change a completed stage's outputs, validators, or instructions | `reopen <stage>` | That stage and everything downstream must re-run; earlier work stays. |
| Change artifact contracts mid-graph | `reopen <producer>` | Consumers must see regenerated inputs. |
| Reorder or rename stages | `reset` | Unit keys are identity; renaming orphans history. |
| Change `foreach` source or `item_name` | `reset` | Item identity and unit keys change. |
| Bump `ir_version` | `reset` | Existing unit records are reinterpreted under new semantics. |

`reset` keeps artifacts on disk; it reinitializes state only.

## What each level of change means for the IR itself

- **Additive, defaulted field** (like `ir_version` itself, or `outputs[].schema_ref`):
  no `ir_version` bump. Old manifests parse unchanged; the field must be
  excluded from the hash if adding it would perturb existing hashes.
- **New stage type or new required field**: no bump if strictly opt-in — a
  manifest that does not use it behaves identically.
- **Changed meaning of an existing field**, changed default, or a removed
  field: requires an `ir_version` bump, because a byte-identical manifest would
  execute differently.
- **Changed unit-key derivation**: requires an `ir_version` bump. Unit keys are
  the identity of durable state.

The rule of thumb: if the same manifest bytes would produce different
execution, bump `ir_version`. If existing manifests are untouched, do not.

## Compatibility guarantees

`tests/workflow-compatibility.test.ts` parses a frozen corpus of manifests
covering standard, foreach, loop, action-dispatch, and remote-job stages, and
asserts the default-applied IR stays stable. Adding a field to the schema
without updating that fixture set is a failing test, not a silent behavior
change.
