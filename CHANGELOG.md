# Changelog

## 3.0.1 — 2026-09-11

### Fixed

- Repair the published skill plugin manifests: every listed skill now exists,
  and the Codex plugin manifest exposes the complete skills directory.
- Update public installation guidance for Claude Code and Codex, and update
  workflow, validator, and operator skills for IR v2 block and observation
  semantics.

## 3.0.0 — 2026-09-04

Breaking: IR v2. `ir_version: 2` is required and never defaulted; a v1 manifest
is rejected with a migration message. Existing runs need `--reset`, which keeps
artifacts on disk and reinitializes state only.

### Breaking

- **`ir_version: 2` is required.** v1 manifests are refused rather than
  reinterpreted: the two generations disagree about what a completed unit
  record means.
- **Success is no longer inferred from changed outputs.** A unit that declares
  acceptance criteria is judged on measured values. The freshness heuristic
  remains only for units that declare no criteria, which is the only signal
  they have.
- **Outcomes are two axes.** `executionOutcome` says whether the unit ran;
  `contractOutcome` says whether its objective was met. `not_applicable` is a
  unit with no objective, and is not success.

### Added

- **Engine-owned observations.** Measurements emit a declared envelope; the
  kernel validates, sequences and stores it. Identity is
  (metric, scope, input digest, evaluator digest), so a stale value cannot
  satisfy a later attempt.
- **Transactional task workspaces.** A mutation runs against an isolated copy
  of exactly what it declared it reads, under a fenced lease and an idempotency
  claim. Validators inspect that copy; only then does it commit, journaled
  prepared -> dispatched -> applied -> measured -> committed.
- **Typed contract outcomes with distinct actions.** Unmet objectives go to a
  declared diagnosis stage, stalls demand a different strategy, unmeasurable
  objectives re-run the measurement and then block, and deferred verifications
  resume as verifications rather than repeating a committed mutation.
- **Run pinning.** A run records the manifest digest plus its model profile,
  evaluator configuration and any domain registry generations. A resume under a
  changed pin fails with `PinMismatchError` naming what drifted.
- **A shipped wire-contract conformance corpus** (`fixtures/wire-contract/`),
  exported through `malaclaw/sdk` alongside the criterion, envelope and
  acceptance surfaces, so a domain layer validates against the engine's schemas
  and arithmetic rather than a second copy of them.

### Fixed

- Fan-out items are scheduled by declared envelope: disjoint items run
  together, overlapping ones serialize instead of racing for a lease.
- Loop stop conditions read the engine-owned observation store, not only
  `reports/metrics.json`.
- Recovery treats an attempt that applied effects and then failed as uncertain
  rather than resumable.

## 2.3.0 — 2026-08-29

### Added

- Workflow stages and dispatched actions can declare a semantic `phase`, which
  is persisted in run state and grouped by the dashboard into an explicit
  phase graph without coupling MalaClaw to any one writing workflow.
- Runtime policies, model tiers, stages, and dispatched actions support Codex
  `model_reasoning_effort`; run state and the dashboard expose the requested
  and actual model/effort for each unit.
- The dashboard can reopen the smallest failed top-level stage while applying
  an explicit per-unit or active-run limit increase, with auditable control
  events and race-safe continuation.

### Fixed

- Recoverable action failures can continue through an action-dispatch stage,
  and focused repairs no longer fail freshness validation merely because an
  unrelated sibling output was intentionally unchanged.
- Dashboard server packaging now copies its runtime dependencies reliably, and
  active-run controls no longer lose a continuation request to stale state.

## 2.2.0 — 2026-08-03

### Added

- Dashboard: **view a PDF or image artifact in the browser.** A new
  `/api/runs/:runId/artifacts/:artifactId/view` endpoint serves those two kinds
  inline, through the same declared-output allowlist as preview and download.
  Because an artifact is worker output, `/view` treats it as untrusted: a
  concrete media type per extension (never a `image/*` wildcard, which `nosniff`
  makes unrenderable), `Content-Security-Policy: sandbox` so a scriptable SVG or
  a JavaScript-bearing PDF cannot execute against the dashboard origin that owns
  the flow control APIs, `default-src 'none'` on SVG, and
  `Cross-Origin-Resource-Policy: same-origin`. The bounded text-preview API is
  unchanged and still refuses binary kinds.

### Fixed

- **Selecting a PDF or image reported a preview failure.** The Artifacts page
  requested a text preview for every selection, so the preview API's deliberate
  refusal of binary content surfaced as "This artifact cannot be previewed".
  The page no longer makes a request it knows will be rejected.
- **A flow reset after a cancellation stopped again immediately.** The
  pause/cancel control lives outside `state.json` so it can interrupt a running
  scheduler, and `--reset` rebuilt the flow state without clearing it. A reset
  graph initialized cleanly and then halted at its first unit, recoverable only
  by deleting the control file by hand. Reset now clears the control first, as
  `approveFlow` and `resumeFlow` already do.

## 2.1.0 — 2026-07-26

### Added

- `malaclaw flow run|continue|resume --simulate`: rehearse a workflow whose
  stages pin expensive runtimes. Every unit that would reach a model, an API, or
  a remote adapter is served by `dry-run`, while `script` units still execute,
  so validators, artifact contracts, approval gates, and durable state are all
  exercised for real. It applies last and only ever downgrades — a rehearsal
  cannot start spending.
- `examples/bug-fix-queue/`: a runnable quick start. A Python repository with
  three real bugs, planned by Claude Code, repaired by Codex one bounded unit
  per issue, and certified by a script that checks for regressions against the
  recorded baseline rather than demanding a fully green suite.
- `examples/offsite-planner/`: a non-coding quick start. Freeze constraints,
  research candidates, independently verify every claim, enforce budget ceilings
  arithmetically, and stop for human approval before anything is sent. Ships
  local HTML fixtures so it runs with no network, accounts, or API keys.
- The execution smoke now rehearses both quick-start examples end to end under
  `--simulate` and asserts they reach their approval gates and spend no tokens.

### Fixed

- **An explicit `--runtime` was silently ignored when the manifest set
  `runtime_policy.primary`.** Resolution returned the policy default ahead of
  the operator's flag, so `malaclaw flow run --runtime codex` against a manifest
  pinned to `dry-run` quietly kept simulating — including in three shipped
  examples whose READMEs documented exactly that command. Precedence is now
  stage pin → `model_tier` → `--runtime` → `runtime_policy.primary` → default.
  This is an observable behaviour change: a workflow that relied on the flag
  being ignored will now honour it. Stage-level pins are unaffected.

## 1.1.0 — 2026-07-26

### Added

- Typed TypeScript authoring SDK, exported as the `malaclaw/sdk` subpath with
  bundled `.d.ts`: `defineWorkflow`, stage/foreach/loop/action builders, YAML
  emitter, and `malaclaw compile`.
- Compile-time workflow modules (`defineModule`, `useModule`, `composeWorkflow`)
  that expand before validation, so the engine only ever sees ordinary stages.
- Structured artifact contracts: an output may carry a `schema_ref`, validated
  after worker success, with path-specific findings injected into the retry
  prompt. Canonical IR exported to `schemas/manifest.schema.json`.
- Built-in validator registry with typed findings, plus a structured subprocess
  validator protocol.
- Typed human review: an approval may ask a question with choices and a response
  schema. Responses persist as immutable, versioned artifacts.
- Checkpoint forks (`malaclaw flow fork`) with recorded parent provenance.
- Opt-in OpenTelemetry export of allowlisted operational metadata only.
- Schema-derived Python authoring SDK under `python/`.
- Rebuilt dashboard: design tokens, shared UI primitives, operator cockpit, run
  graph/timeline, review inbox, artifact explorer, experiment lineage, and a
  workflow studio with a save preflight.
- `npm run smoke:execution` — validates every checked-in example through the
  engine and executes a real flow. Wired into CI.

### Fixed

Each of these blocked an entire category of use and was found by running
workflows rather than compiling them.

- **Foreach commands never resolved item templates.** `stepToSpec` mapped every
  path-bearing field except `command`, so a step passing `{{item.id}}` as an
  argument received the literal template. This blocked all item-scoped script
  execution.
- **`Manifest.parse` was not idempotent.** `normalizeOutputs` adds
  `output_contracts` and the unit schemas are `.strict()`, so re-parsing threw.
  `malaclaw validate` loads then resolves — two parses — so every workflow using
  a `schema_ref` output failed validation.
- **`required_output_exists` passed vacuously on glob-only outputs.** A stage
  whose every declared output was a glob could produce nothing and still report
  success. Globs are now enforced when no concrete output exists; an incidental
  glob beside a concrete output stays optional.
- **A Claude-Code-shaped tool grant was presented to Codex as authoritative.**
  `allowed_tools` maps to `--allowedTools`, which Codex ignores; the prompt still
  listed those names as the stage's grant, so the worker concluded it had no
  usable tools. Runtimes now declare `enforcesToolGrant`.
- Review responses could silently overwrite a recorded human decision; they are
  now written per revision with an exclusive flag.
- Telemetry export no longer forwards free-form `reason` prose, and its dynamic
  import can no longer raise an unhandled rejection.

### Changed

- `docs/how-it-works.md` documents the `required_output_exists` glob rule.
- `docs/crew-level1-evaluation.md` records the measured MC-10.1 result and
  defers MC-10.2 through MC-10.6 with explicit triggers.
