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
  ir_version: 2
  stages: [...]
```

`ir_version` declares which generation of the IR a manifest targets.

**IR v2 requires `ir_version: 2` explicitly, and never defaults it.** A v1
manifest is rejected with a migration message rather than being read under v2
semantics, because the two generations disagree about what a completed unit
means: under v1 a stage that changed its outputs had succeeded, and under v2
that inference does not exist. Defaulting would silently reinterpret every
manifest written before the change.

The engine records it in `.malaclaw/flow/state.json` as `irVersion`.

### What IR v2 adds

A work unit — a stage, a fan-out step, a loop child, or a catalog action —
declares what it does and how it is judged:

| Field | Meaning |
| --- | --- |
| `kind` | `mutation`, `measurement` or plain. A mutation changes the workspace; a measurement observes it and may not write to it. |
| `reads` | What the unit may see. It is materialized into an isolated task workspace, so an undeclared read is impossible rather than merely detectable. |
| `writes` / `owns` | Its effect envelope. Anything changed outside it is an `undeclared_write` and nothing commits, including the valid half. |
| `writes_observations` | Which metrics its envelope may append. An observation nobody scheduled is one no contract accounted for. |
| `evaluate_with` | The measurements that run AFTER its effects, so the values judging an attempt describe the workspace that attempt produced. |
| `acceptance` | What "done" means: metric criteria compared by the kernel, or verification criteria answered by a named verifier. |
| `must_improve` | Movement that counts as progress when the target is not yet reached. |
| `must_preserve` | Invariants that must not regress. A unit declaring one must also declare `corrective_capability`. |
| `corrective_capability` | Who is authorized to act while a block this unit raised still stands. |
| `on_diagnose` | The stage to run when the objective is unmet. It runs; it is not merely recorded. |

Three consequences worth stating plainly:

- **Success is no longer inferred from changed outputs.** A unit that declares
  acceptance criteria is judged on measured values. Rewriting a file is not
  evidence that the objective moved, and rewriting nothing is not evidence that
  it did not.
- **Mutations execute in an isolated task workspace and commit as a unit.**
  Validators inspect that workspace before anything is committed, so a rejected
  attempt leaves no bytes behind.
- **The kernel owns observation storage, sequencing and acceptance
  arithmetic**, per the wire contract shipped in `fixtures/wire-contract/`. A
  domain layer emits envelopes and criteria; it does not implement a second
  copy of the comparison.

### Engine state a unit may read

`.malaclaw/` is never materialized. It is skipped while walking the canonical
workspace, *before* declared reads are matched, so a unit that declares
`.malaclaw/observations/**` or `.malaclaw/flow/checkpoints/**` receives
nothing — the declaration parses, matches zero files, and the worker proceeds
as though the state were empty. That is intended: handing a worker `state.json`
or the observation log would hand it the mutable control plane, and a unit that
could edit its own measured history would be grading itself.

Some units legitimately need a fact only the engine has. The kernel derives it
and publishes it read-only, the same way it issues producer receipts:

| Path | Contents |
| --- | --- |
| `.malaclaw/flow/engine-snapshot/observations.json` | Every recorded observation, for a unit reasoning about an objective's history. |
| `.malaclaw/flow/engine-snapshot/checkpoints.json` | The completed-unit index. |

A snapshot is written **only** when the unit's own `reads` name it, so this
never widens what a worker can see, and its digest is registered in the commit
baseline, so altering one is an ordinary `undeclared_write`. If the engine
cannot build a snapshot it still writes one, carrying an `unavailable` reason
rather than an empty result, so the consumer fails closed and can say what it
could not read.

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

## What a block records, and what clears it

A block is raised when an attempt leaves the workspace in a state nobody decided
to keep. Clearing one is a claim that the objective it names is satisfied again,
so a block records everything needed to check that claim rather than only the
numbers that failed:

| Field | Why it is stored |
| --- | --- |
| `criteria` | The EXACT typed criteria the unit was judged on — operator, target, tolerance, direction. Reconstructing them from `before` cannot work: a number carries no direction, so every objective was rebuilt as `at_least`/`maximize`, and a minimizing metric was then judged backwards. |
| `measurement_stages` | The declared stages that produce those criteria, so a repair re-measures with what the manifest says produces them. |
| `observed_through` | The observation-store sequence at the moment of raising. Evidence has to POST-DATE the failure it answers; without a floor, any record in the store satisfied the block, including one from months earlier. |
| `measured_by` | Which evaluator produced each protected metric. A value from a rebuilt script or a re-prompted judge is not on the same scale as the one that failed. |
| `dispatch` | Which stage, action id, capability and findings this work was dispatched from, when it came from an action dispatch. A corrective repair is materialized the same way the failed attempt was, or the domain compiles a different repair — or, for a capability whose materializer writes its repair packet, none at all. |
| `unbindable` | Why measurement cannot answer this block, when it cannot. Its presence forces the block to be operator-owned. |

`blockClearance()` is the single judge, used by the corrective dispatch and the
operator resolution alike. Two independent copies of this rule is how the repair
path came to clear blocks the operator path would have refused.

It fails closed. A block that records no criteria, or no observation floor,
cannot be cleared by any measurement — `malaclaw flow resolve-block <id> --force`
records an explicit operator override instead, and the history says it was
unmeasured. A measurement from a different evaluator needs
`--accept-rebased-evaluator`, so a deliberately revised evaluator is a decision
someone made rather than a silent change of scale.

Freshness is measured against **two** floors, because they answer different
questions. `observed_through` asks whether evidence post-dates the *failure*.
The corrective path adds a second floor — the store's high-water mark when the
repair started — which asks whether it post-dates *this repair*. Without the
second, a measurement that landed in between (a scheduled re-measurement,
another unit's evaluator, an operator running the stage by hand) counted as
proof that the repair worked.

### Every block can be cleared by someone

One capability is authorized to act on a block, and the two kinds need different
things to be true:

- an **automated** corrective capability clears its block by measuring, which
  requires criteria, at least one declared stage that produces them, and a
  floor;
- an **operator** clears it by deciding, and requires none of that.

`raiseBlock` classifies on exactly that, once, when the block is created. A
block that named an automated capability while carrying nothing to measure was a
dead end: `repair-block` refused it and sent the operator to `resolve-block
--force`, which refused it right back because the capability was not `operator`.
Neither command was wrong — the block was, and the classification makes it
unrepresentable.

The corrective action itself runs as an ORDINARY unit, through the same pipeline
as any other: the domain materializer, the exact repair packet, the declared
validators before commit, the transaction and lease, the idempotency claim, the
full `prepared -> dispatched -> applied -> measured -> committed` journal, and
every stage in `evaluate_with` run as a unit in its own right. There is no
second execution path to keep in step with this one.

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
| Adopt IR v2 | `reset` | v2 redefines what a completed unit record means: outcomes split into execution and contract axes, and success is no longer inferred from changed outputs. Artifacts stay on disk. |
| Change the run pin's environment (model profile, evaluator configuration, registry generation) | `reset` | Resuming would compare observations taken under two definitions as one measurement series. The engine names what drifted. |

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
