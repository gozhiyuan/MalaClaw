# Harness-native crew: Level 1 evaluation (MC-10.1)

This records the measured result of the Level 1 prototype, which the roadmap's
decision gate depends on:

> Proceed to Level 2 only if Level 1 cannot satisfy one or more non-negotiable
> requirements for LongExperiment, MrMaLiang review, or regulated workflows.

## Run

| | |
| --- | --- |
| Runtime | `codex` (codex-cli 0.145.0-alpha.18) |
| Fixture | `examples/workflows/harness-native-crew/` |
| Skill | `skills/research-team/SKILL.md` |
| Output contract | `schemas/research-synthesis.schema.json` |
| Result | Completed, first attempt |
| Usage | 13,951 tokens, one durable unit |

## Criteria

| Requirement | Result | Evidence |
| --- | --- | --- |
| Output contract | **Pass** | One schema-valid `reports/research-synthesis.json`; the `schema_ref` contract validated after worker success. |
| Budget visibility | **Pass** | Aggregate token and unit usage reported by the engine. |
| Failure behavior | **Pass** | The first run failed closed and was classified `llm_contract`, with a durable blocker report. |
| Resume | **Pass** | Re-running the completed flow consumed zero additional tokens and did not re-execute the settled unit. |
| Audit | **Pass** | Prompt and log retained per attempt under `.malaclaw/flow/`, alongside the produced artifact. |
| Bounded delegation | **Not exercised** | No delegation occurred, so the cap was never under test. |
| Tool policy | **Not enforced by this runtime** | Codex has no `--allowedTools` equivalent; it is sandbox-scoped instead. |
| Cancellation | **Not tested** | Requires a long-running unit to interrupt. |

## The decisive finding

The worker returned `delegation_mode: "serial-fallback"`.

**Codex exposes no native subagent delegation to a headless `codex exec` unit.**
The skill's documented fallback engaged: one worker performed the researcher,
critic, and synthesizer perspectives serially and recorded that limitation
honestly rather than claiming a delegated run.

The output was substantive — three evidence-bearing claims, five critiques, and
three limitations — so Level 1 delivers a usable bounded-collaboration result on
Codex. What it does **not** deliver there is real parallel delegation, per-role
resumability, or per-role cost attribution.

## Two defects this run exposed

Both are fixed, with regression tests:

1. **`Manifest.parse` was not idempotent.** `normalizeOutputs` adds
   `output_contracts`, and the unit schemas are `.strict()`, so re-parsing an
   already-parsed manifest threw. `malaclaw validate` loads and then resolves —
   it parses twice — so **every workflow using a `schema_ref` output failed
   validation**, including this fixture.

2. **A Claude-Code-shaped tool grant was presented to Codex as authoritative.**
   `allowed_tools` maps to `--allowedTools`, which Codex ignores. The prompt
   still listed those names as the stage's harness grant, so the worker
   concluded it had no usable tools, refused to fabricate a synthesis, and
   blocked. Runtimes now declare `enforcesToolGrant`, and the prompt describes
   the grant as advisory when the runtime does not enforce it.

The second is worth keeping in mind beyond this fixture: a stage contract must
not assert a constraint the selected runtime never applies.

## Recommendation

Level 1 satisfies every requirement that was testable here, so nothing in this
evaluation *forces* Level 2. The open question is a product decision, not a
measurement:

- If bounded serial collaboration inside one durable unit is enough, keep
  Level 1 and close MC-10.2 through MC-10.6 as not needed.
- If LongExperiment or a regulated workflow requires genuine parallel roles,
  per-role resume, or per-role budget attribution, Codex cannot provide them at
  this version and Level 2 becomes justified.

Re-run this evaluation against `claude-code` before deciding — it enforces tool
grants and may expose native delegation that Codex does not.

## Status of MC-10.2 through MC-10.6 (engine-managed crew)

**Deferred, not abandoned.** These tasks are gated on this evaluation, and the
evaluation did not produce a reason to build them:

| Task | State |
| --- | --- |
| MC-10.2 Define engine-managed Crew schema | Deferred |
| MC-10.3 Generalize existing action dispatch | Deferred |
| MC-10.4 Define Crew persistence and recovery | Deferred |
| MC-10.5 Add Crew dashboard projection | Deferred |
| MC-10.6 Add Crew conformance tests | Deferred |

Level 1 satisfied every criterion that was testable here. The one measured gap
is that Codex returns `serial-fallback` rather than true parallel delegation,
and nothing in the current product requires parallel roles.

### What would justify starting them

Any one of these, observed rather than anticipated:

1. **Per-role resume.** A delegated role's work must survive a control-plane
   restart independently. Level 1 resumes the whole unit or nothing.
2. **Per-role budget attribution.** A run must attribute tokens, time, or cost
   to an individual role. Level 1 reports one aggregate per unit.
3. **Per-role cancellation.** An operator must stop one role without cancelling
   the whole unit.
4. **Enforced role catalogs under audit.** A regulated workflow must *prove*
   that only declared roles ran, rather than trusting prompt compliance.
5. **Measured wall-clock pressure.** Serial execution of three perspectives
   becomes the dominant cost in a real LongExperiment round.

Requirements 1 through 4 are structurally impossible at Level 1: the harness
owns the delegation, so MalaClaw cannot persist, bill, cancel, or certify what
it never scheduled. If one of them becomes non-negotiable, Level 2 is the
answer and MC-10.3's plan — reusing `WorkflowAction`, `ActionDispatchStage`,
and `runActionDispatchStage()` rather than adding a second scheduler — remains
the intended approach.

### Before reopening the decision

Re-run this evaluation against `claude-code`. It enforces `allowed_tools`
(`enforcesToolGrant`), so it may expose native delegation Codex lacks. A Level 1
that delegates for real on at least one supported harness weakens the case for
Level 2 considerably.
