# Execution reliability redesign

Status: implementation in progress, 2026-10-10. A transactional store adapter
and attempt protocol now exist under qualification. The existing task contract
cycle supports internal accepted-backend injection, but the public engine still
uses file persistence. This is not complete-run release qualification.

## Transactional execution-service composition (under qualification)

`TransactionalExecutionServices` composes run/control persistence, attempts,
immutable revisions, acceptance, approvals and budgets with one caller-owned
store. It supplies the existing accepted-task injection and asynchronous scope;
it has no scheduling loop and never closes the caller's store. Immutable bytes
use the existing flow-path helper rather than a separate authoritative ledger.

Initialization requires a complete validated pin. The first snapshot and its
initialization event commit together; repeating initialization checks identity
and returns the existing snapshot without an event or generation increment.
Removed run state, orphan records, existing run events, and physical legacy
state require explicit recovery/migration. Accepted input imports may precede
initialization. Limits are configured after initialization, not smuggled into
an orphan run. This is an internal composition boundary: backend selection,
workspace migration, observations/checkpoints and canonical projection still
need complete public-engine integration before activation.

Nine service tests cover initialization/replay, concurrent initializers,
rollback when the event append fails, the combined run/task/budget/control
path, orphan records, removed/legacy state and caller-owned store lifetime.
The combined test demonstrates that artifact acceptance does not invent model
usage or refund uncertain spend, and a shared pause blocks the next task.

Qualification: production build `0db5ffee7519` passed 107 full-suite files,
1,131 tests and 1 skipped; the expanded engine-only matrix passed 25 files and
281 cases. Dashboard build and all 93 tests passed, and both repositories'
whitespace checks passed. The preceding full paper matrix completed 270 paper
cases (both complete offline fixtures) on production `0bab452f9ac7`; its engine
group passed 272 source cases, including the newly added five authority tests,
while child-process fixtures still loaded that prior production build. The
subsequent engine-only result qualifies those cases on the new build; the new
internal service bundle was not exercised by a complete paper or live pilot.

## Same-authority run/task integration (under qualification)

The accepted-task boundary now permits a pinned transactional run when its
asynchronous run repository and task backend share the exact ExecutionStore.
It probes the physical file repository separately for legacy state; a scoped
SQL snapshot is no longer misclassified as a file-backed run. A scoped file
repository or a different transactional store is rejected before preparation
or receipt restoration. Existing physical file state still requires explicit
migration even when a transactional scope is present.

Five regression cases cover same-store execution through the existing script,
validation, acceptance and finalization cycle, cross-store preparation, file
authority, hidden physical legacy state, and cross-store recovery. The first
two failed before the implementation. Focused source qualification passed 49
tests across accepted-contract-cycle, flow-context and flow-persistence;
TypeScript no-emit checking and whitespace checking passed. Production was not
rebuilt while the full paper matrix on `0bab452f9ac7` was running. Process-kill
cases in this focused suite therefore still load that prior production build;
these results do not qualify the new change in production or activate the
public transactional scheduler.

## Authority and boundaries

Keep `malaclaw.yaml` as the canonical IR and one coordinator as the scheduling
authority. Domain evidence and manuscript decisions belong to applications.
CLI, dashboard and supervisor must use the same operator services.

Target responsibilities:

- Workflow planner: runnable units, dependencies, loops and fanout.
- Contract service: grants, validators, measurements and acceptance decisions.
- Attempt protocol: identities, ownership, lifecycle and recovery decisions.
- Artifact repository: staged immutable revisions and accepted references.
- Execution store: authoritative runs, attempts, approvals and budgets.
- Runtime adapters: execute/observe/cancel/collect, never accept canonical work.
- Operator service: status, approval, cancellation and reconciliation.

Do not introduce another scheduler or dual-write independently authoritative
file and database stores. A future external backend replaces local durable
orchestration. It does not sit below a competing local scheduler.

## Implemented foundation

`recovery-plan.ts` extracts the current conservative recovery decision from
`engine.ts`. It consumes a captured attempt journal, lease, checkpoint, current
run identities and explicit time. The journal projection is shared with
`attempts.ts`; classification and identity selection use the same journal read.
The file-backed engine calls this module. This is not yet a transactional
multi-record snapshot or automatic reconciliation of external effects.

Heartbeat shutdown now returns a promise and drains in-flight renewal before
transaction release/cleanup. At most one renewal may be in flight, and a
pending read cannot start a new renewal after stop. Callers must await stop.

`failure-protocol.ts` provides an opt-in structured script failure. Emit one
line on stdout or stderr before a nonzero exit:

```text
MALACLAW_FAILURE_V1 {"version":1,"code":"invalid_selection","failure_class":"deterministic_contract","message":"Selection is inconsistent.","remediation":"Repair the selection inputs.","retryable":false}
```

The script runtime validates the envelope and the engine records its code,
class and remediation. Nonretryable failures stop after the actual attempt;
retryable failures remain subject to the workflow's attempt ceiling. Malformed
or multiple envelopes fail closed as `invalid_failure_protocol`. Successful
exit still follows normal validation/acceptance; a failure envelope cannot
approve artifacts or relax a gate. Scripts without this protocol retain their
existing behavior. Emit only public-safe diagnostics, not credentials or
private reasoning.

First-tranche verification: build passed; full suite passed with 957 tests and
1 skipped; lease safety passed ten additional repetitions; whitespace check
passed. The shutdown regression failed on the former heartbeat implementation
before the fix. These results do not qualify the pending backend migration.

## Transactional foundation (not activated)

`execution-store.ts` defines a scheduler-neutral persistence boundary.
`sqlite-execution-store.ts` implements synchronous atomic transactions with
WAL/FULL durability, strict format checking, compare-and-swap record revisions,
append-only ordered events, and tombstones that prevent delete/recreate ABA.
It lazily loads Node's built-in SQLite; the existing file backend is unchanged.
Diagnostic open does not create missing state. Initialization refuses existing
state. Corrupt/unsupported databases fail closed; no file-backend fallback.

`transactional-attempts.ts` atomically prepares claim, lease, attempt, active-unit
pointer and journal. It persists dispatch intent before granting dispatch,
fences expired/superseded ownership and stale input revisions, and refuses
blind redispatch even after reopen or a changed input key. Effects are typed
as isolated, provider read, model, or remote job. Automatic effect-specific
reconciliation and runtime wiring remain to be implemented.

`artifact-revisions.ts` now stages content-addressed, synced immutable bytes
without replacing existing blobs, and verifies checksum/size/type on read.
`artifact-acceptance.ts` binds atomic accepted references and a receipt to a
current ownership fence, exact input revision, declared write grant and prior
output revisions. Deletions retain revision tombstones. Receipt replay answers
lost acknowledgements without incrementing references or replaying work.
Its attempt state is `artifacts_accepted`, not objective success; only the
post-effect contract cycle may pass that judgment. Public-engine wiring and
canonical workspace projection are still pending.

`durable-budgets.ts` adds per-resource accounts and per-invocation reservations.
The new attempt protocol requires a positive token reservation and one call
reservation for model dispatch, atomically consuming dispatch permission with
the intent. Multi-resource reservations and usage settlement are atomic;
duplicate reports do not double-charge. Null usage remains held across restart,
and accepted artifact receipts cannot refund uncertain spending. A reservation
may be voided only before dispatch. Actual overruns are recorded, not clamped,
and block further capacity. This is not a dollar-spend guarantee or proof of
exactly-once provider processing. Runtime usage ingestion, per-phase allocation
and automatic provider reconciliation remain pending.

Store tests kill an actual child process before commit and after commit but
before acknowledgement, proving all related records/events disappear or
survive together. This proves SQL transaction recovery, not complete engine
acceptance or provider billing semantics. Build before these tests: children
load the production `dist/` adapter. No SQLite file is created in existing runs
by these changes. Do not manually inject one into a legacy workspace.

Current foundation verification (2026-10-10): build passed; full MalaClaw suite
passed, 99 files, 995 tests and 1 skipped. The cross-repository matrix passed
all six paper groups (261 tests, including both full offline paper fixtures)
and its then-current engine group (122 tests). After the final adapter rebuild,
the expanded engine-only matrix passed 129 tests including the budget ledger.
Both repositories passed `git diff --check`. This does not qualify the new
backend for complete paper execution: the matrix's paper runs still use the
existing file backend. No live pilot was restarted.

## Remaining implementation milestones

1. Extract workflow planning, contract acceptance and operator service from the
   engine, preserving public IR, runtime pinning and behavior with tests.
2. Put existing persistence behind a local-backend interface. Design the full
   transaction schema before activating SQLite: runs/units, attempts,
   dispatch intents, leases/generations, artifact acceptance, approvals,
   budget reservations/usage and structured diagnostic events.
3. Replace persistence for new versioned runs. Retain legacy runs on their
   pinned backend; require an explicit validated migration for old state.
   Update `AGENTS.md` and format compatibility alongside this change.
4. Activate the qualified accepted-artifact task boundary in the public engine
   after complete-run persistence is integrated. Canonical workspace projection
   still needs recovery; internally, task inputs already materialize from
   accepted revisions rather than partial projections.
5. Implement public reconciliation, durable waits and effect-aware replay.
   Persist dispatch intent before dispatch. A local claim does not establish
   whether a remote provider processed a request.
6. Qualify source/section checkpointing and bounded repair through the real
   public commands, then conduct explicitly bounded live pilots.

## Required correctness properties

- Expired or superseded workers cannot accept outputs.
- A receipt proves accepted work even when completion acknowledgement is lost.
- Incomplete workspace materialization can be rebuilt from accepted revisions.
- Dispatch retry does not imply exactly-once external API processing or billing.
- Unknown usage remains unresolved/reserved, not silently zero.
- Approval is bound to the exact reviewed artifact revision.
- Infrastructure retry and intellectual repair budgets are distinct.
- Cancellation/restart never makes failed scientific verification pass.

Use process-kill tests around dispatch, validation, staging, acceptance,
materialization and acknowledgement. Cover duplicate/late results, approval
restart, quotas, malformed output, concurrent fanout and changed revisions.
Do not claim flagship readiness from unit tests alone.

## Run/control context propagation (under qualification)

`flow-context.ts` carries one `FlowPersistence` authority across asynchronous
service calls. The existing public engine and unlocked engine entry point bind
their file repository for the complete operation. Run state, events and operator
controls use that scope, rather than each independently selecting persistence.
The state-save helper accepts a state/event batch; the control-clear helper
forwards an optional exact acknowledgement fence.

Scopes bind filesystem-resolved workspace identity, including aliases and
not-yet-created roots. Foreign-root access, same-root authority replacement and
callbacks escaped past scope completion fail rather than falling back to files.
Explicit nested different-workspace scopes restore their parent; parallel scopes
remain isolated. Repository/store lifetime stays with the caller.

Transactional scopes currently qualify run/control helper calls and diagnostics
only. Legacy scheduler/operator mutations, corrective materialization and remote
reconciliation refuse them before filesystem effects: their remaining services
still own file-backed attempts, artifacts or reviews. This prevents independently
authoritative partial SQL activation. No public backend flag or legacy migration
is introduced by this seam. Accepted task/operator/service context propagation,
observations/verifications, checkpoint projection and complete SQL execution
remain to be integrated before that guard can be relaxed.

Ten new context regressions cover the real SQL repository through shared helpers,
state/event batching, fenced control acknowledgement, concurrent/nested scopes,
aliases, late callbacks, repository failure without fallback, actual scoped
file-engine execution and legacy mutation refusal. Type-checking and focused
source tests passed. The paper matrix on runtime `f502caa5f14e` subsequently passed
270 paper cases and 237 engine cases. After it terminated, the context build
(`254921b130de`) passed the full suite (1,111 tests, 1 skipped), the expanded
247-case engine-only matrix, and dashboard build/all 93 tests. The paper fixtures
still used the preceding production build and public file backend, not SQL.
The subsequent full source suite passed 1,111 tests and 1 skipped in 106 files.
That includes the final alias/context and shared-helper acknowledgement changes;
it does not establish public SQL paper qualification.

## Complete initial run identity (under qualification)

`createInitialFlowState` separates construction from persistence. A supplied pin
must match the workflow IR and manifest digest; the constructor derives its
digest and refuses conflicting identity before any write. The public engine
now constructs its initial state with the complete pin before the first save,
passing `flow_initialized` in the same state/event batch. SQL commits that batch
atomically; file persistence still advertises separate state/event durability.
Legacy helper calls may omit a pin for compatibility, not as SQL migration.

The first SQL initialization test exposed an explicit undefined `phase` property
that file JSON had omitted. The constructor now omits absent phases; lossless
JSON storage remains strict. Regressions prove pinned construction, conflicting
IR/manifest refusal, first-save pin presence in the actual file engine, SQL
initialization followed by status changes without repinning, and initial-event
failure rolling back both state and event without advancing caller generation.
This does not relax run identity checks or enable the incomplete SQL engine.

Production build `0bab452f9ac7` passed the full suite: 1,117 tests and 1 skipped.
The expanded engine-only matrix passed 267 cases in 24 files. Dashboard build
and all 93 dashboard tests passed; whitespace checks passed in both repositories.
The complete paper matrix is being rerun to qualify this initialization/context
change. No live pilot was started; public SQL scheduling remains disabled.

## Public remote submission intent and operator reconciliation (2026-10-10)

The public file-backed engine persists a unique `remoteSubmissionIntent` before
launching a submit adapter. A valid receipt atomically replaces that pending
intent in the run snapshot with the provider handle. Unresolved intent survives
orphan recovery and explicit retry; reset/reopen refuse to discard it, and the
common unit boundary blocks runtime overrides and simulation from bypassing it.
There is no new independently authoritative provider ledger or scheduler.

`flow reconcile-remote` calls a shared service under the coordinator lock. It
requires the exact saved intent ID and an explicit operator attestation after
provider inspection: an existing job identity, or established non-submission.
Only the inspection rationale's digest is retained. Matching decisions replay;
contradictions/stale identities and active coordinators fail. Reconciliation
does not execute work, mark units successful, approve artifacts, or release
human gates. Existing retry/resume remains necessary after a decision.

Eight new regressions include inspection from inside the fake submit adapter
proving the intent is already durable, retry/reset/reopen/simulation refusal,
positive/negative decisions, replay/conflict, coordinator exclusion, and a real
coordinator kill with a lost receipt followed by production recovery and the
public reconciliation CLI. The full suite passed 1,101 tests and 1 skipped;
production and dashboard builds passed (runtime digest `f502caa5f14e`).
All 93 dashboard tests passed; the expanded engine-only matrix passed 237 cases
in 22 files, and both repositories passed whitespace checks. The full paper
matrix is being rerun against this build; do not substitute the engine-only
result for that qualification.

This guards new file-backed submissions, not legacy missing intent reconstruction
or automatic proof of remote nonprocessing. Generic provider/model reconciliation,
usage ingestion and whole-engine transactional activation remain pending. An
operator assertion is not exactly-once processing or billing. The prior 270-case
paper matrix used `f6ac2c551941`; it does not yet qualify this additional change.

## Public remote-job receipt safety (2026-10-10)

The file-backed public engine now awaits validated remote-handle persistence
before the runtime collects results. The main and fallback runtime requests
share this hook. Receipt parsing requires one valid version-1 response; polling,
collection and cancellation cannot change the known job/provider identity.
Provider delays are bounded to the supported timer range. Persistence failure
retains the known handle in the result but stops collection and automatic retry.

Submission timeout/abort without a valid receipt stops automatic retry as
`remote_submit_uncertain`. A receipt emitted before timeout is saved and retained.
This is not an atomic provider submission or a durable reconciliation service:
an operator must reconcile unknown external processing before explicit retry,
and a crash before receipt persistence still requires reconciliation.

Seventeen added regressions cover persistence barriers/failure, invalid and
ambiguous receipts, identity changes, timer bounds, submission timeout, public
engine persistence-before-collection, pending restart without resubmission and
nonretryable failure despite available retry capacity. Production build passed
(digest prefix `f6ac2c551941`); full suite passed 1,092 tests and 1 skipped;
dashboard build and all 93 dashboard tests passed. The expanded engine-only
matrix passed 228 cases in 21 files; paper cases were not run in that invocation.
These do not qualify public
SQL execution or live paper quality. No paid/live run was restarted.

A subsequent real coordinator-kill test reproduced orphan recovery dropping
the persisted remote handle (`submit`, `submit`, `collect`). Recovery now retains
that handle while resetting unfinished unit execution; the regression observes
`submit`, `status`, `collect` and still requires artifact validation. The full
source suite passed 1,093 tests and 1 skipped after this fix. The production
build was intentionally not replaced while the offline paper matrix was pinned
to `f6ac2c551941`. That matrix subsequently passed all 270 paper cases (including
both complete offline fixtures) and 229 engine cases. The production build was
then refreshed to `86e2d768941c`; the crash test now uses production imports in
both the killed coordinator and a separate recovery/resume process, and the
full suite again passed 1,093 tests and 1 skipped. The paper fixtures still use
the public file backend and were completed on the preceding build, not SQL.
The refreshed engine-only matrix passed 229 cases in 21 files. Dashboard build
and all 93 dashboard tests passed with the refreshed runtime; whitespace checks
passed in both repositories. No qualification process remains running.

## File-backed approval content binding (2026-10-10)

Public approval commands now bind human decisions to a queued `ReviewSnapshot`:
sorted artifact patterns, content hashes, concrete absence, and matching glob
membership. Budget approvals remain spend authorizations and are not converted
into artifact reviews. Pre-execution authorization binds inputs; post-execution
review binds outputs, plus the question's related artifacts in either case.

Plain approval, typed responses and batch approval reject changed review bytes
before releasing gates. Caller-supplied hashes must match the queued revision;
the recorded response contains the complete engine-captured hash set. Granted
snapshots are checked on resume and before another unit dispatches, including
changes introduced by an intermediate stage in the same run. Symlinks escaping
the workspace and unreadable files cannot silently disappear from review.

For a legacy pending human approval without a snapshot, the first approval
attempt records current content but does NOT grant approval. The operator must
inspect that bound content and repeat the decision. Previously granted legacy
approvals without bindings are not retroactively claimed to be verified.

The queue persists its blocked gate before hashing files, so inspection failure
does not remove the gate. Standard and fan-out scheduling restore missing gates
for succeeded work after a crash rather than rerunning it or skipping review.
File snapshots cannot establish accepted-catalog revision identity or atomic
artifact/state transactions; SQL revision-bound approval acceptance is still
required before transactional public activation.

Verification: production build digest prefix `9218535e3d4f`; full MalaClaw suite
passed 1,059 tests and 1 skipped, including 11 new approval regressions.
Dashboard build and all 93 dashboard tests passed; the route fixture now checks
the explicit legacy-review upgrade rather than expecting an unbound grant.
The complete cross-repository matrix subsequently passed all 270 paper cases,
including both complete offline paper fixtures, and 193 engine cases. Those
paper fixtures still use the public file backend. No live pilot was restarted.

## Transactional accepted-revision approvals (under qualification)

`TransactionalApprovals` shares the ExecutionStore with run snapshots, artifact
references, attempts and budgets. Request creation atomically captures accepted
revision IDs (including tombstones and glob membership), the pending gate and
the run event. Questions have single-use identities; a replacement question
does not overwrite an earlier decision. Budget authorization is excluded.

Decisions materialize immutable accepted bytes into a private workspace and
reuse the existing review-response validator. Canonical schema replacements
cannot relax a structured-answer gate. Schema-local accepted inventory joins
the revision footprint; undeclared/external schema dependencies cannot fall back
to the canonical workspace. The same transaction then rechecks question/run
identity, question projection, accepted revisions and generation before writing
the decision, releasing the gate and appending the event. Response hashes come
from the accepted snapshot, not caller assertions. No feedback or artifact
bodies are added to diagnostic events.

An approval flag alone cannot authorize transactional execution. Run saves and
attempt preparation/dispatch verify the decision revision, its current-review
pointer, run identity and current accepted artifact footprint. An older approved
decision cannot be resurrected after a newer question was rejected. Explicit
withdrawal revokes the active gate/reference without hiding the earlier
response; a replacement requires a new question ID. Diagnostics can still read
stale run state and decision receipts without authorizing dispatch.

Qualifications include schema validation against accepted rather than editable
bytes, changed/same-byte/delete-recreate revisions, new glob matches, races
during validation, transaction rollback at event append, explicit withdrawal,
and real process kills before/after decision commit. These are internal service
tests, not public SQL CLI/dashboard integration. Backend selection, migration,
scheduler/operator context propagation and provider reconciliation remain open.

After the accepted-review implementation, production build passed (digest
prefix `c104cd7ed99d`), full MalaClaw suite passed 1,075 tests and 1 skipped,
the expanded engine-only matrix passed 209 cases, and dashboard build plus all
93 tests passed. Whitespace checks passed in both repositories. The 270 paper
cases were completed before this internal-only transactional service tranche;
they were not rerun on a public SQL backend, which remains unavailable.

## Run/control persistence boundary (under qualification)

`FlowPersistence` separates run snapshots, events and operator controls from
the scheduler. Existing state entry points now delegate to the file repository;
the file backend explicitly advertises non-atomic state/event writes. This
preserves legacy generation-zero reset semantics, not a migration to SQL.

`TransactionalFlowPersistence` uses the same ExecutionStore as attempts,
receipts and budgets. It commits a run snapshot and supplied events atomically,
rejects stale generations, does not advance caller generations on rollback,
and refuses implicit reset, removed-run recreation or changed run identity.
Pending approvals remain in the run snapshot; revision-bound approval acceptance
and whole-engine context propagation remain to be integrated. It is not selected
by public commands yet.

Operator requests are independent from scheduler snapshots. New requests have
unique IDs, including when timestamps coincide; acknowledgement can compare the
observed record and refuse to erase a newer cancel/pause request. File-backed
requests now use lock-serialized atomic rename instead of an in-place write.
Unreadable or malformed file control fails closed instead of looking absent.
Explicit operator clear remains available. The cancellation watcher drains
pending reads, scopes observation to the worker lifetime and propagates control
read failures without unhandled polling rejections or late aborts.

Transactional attempt preparation and dispatch now check the shared operator
record in the same transaction. A request between preparation and dispatch
cannot consume dispatch permission or mark a model reservation spent. Pending
control returns an actionable operator-required outcome at the task boundary;
it cannot leave partial input/claim records. Already dispatched runtime
cancellation still needs shared-backend observation when public activation is
implemented; the public file engine uses the qualified file cancellation watch.

Production verification after this tranche: build digest prefix `c5b44d7d9225`;
103 test files passed, 1,048 tests passed and 1 skipped; expanded engine-only
matrix passed 182 tests. Real process-kill tests exercise production run-save
before SQL commit and after commit before acknowledgement, proving run state
and supplied events roll back/survive together. Dashboard build passed. This
does not activate SQL public scheduling or complete approval/provider recovery.

## Accepted-task integration qualification (2026-10-10)

The existing begin/commit/measure/end transaction boundary now supports an
internal `acceptedBackend` context. It rejects legacy run/control state rather
than combining authoritative stores. The public engine does not select it yet.

Task inputs materialize from checksum-verified immutable revisions in a captured
grant-scoped snapshot. Dispatch, acceptance and finalization fence changes to
dependencies, output bases and glob membership. Output acceptance uses the
original snapshot's CAS revisions, not freshly read bases. Undeclared writes
still fail through the existing task diff boundary.

`resumeAcceptedTransaction` restores only unfinished accepted attempts under new
ownership. It rebuilds original inputs plus receipt effects without redispatch,
and requires the caller to rerun the original post-effect verification. A receipt
is not scientific approval. Live ownership, changed identity, stale accepted
revisions and terminal failures block restoration. Missing bytes preserve the
receipt and release ownership; unknown provider usage is not refunded.

Qualification includes a real child using the built ScriptRuntime, validators
and contract cycle, killed after acceptance before finalization. Recovery
reconstructs its outputs and finalizes after validation with unchanged dispatch
intent. This is task-boundary crash recovery, not yet public-command whole-run
recovery. Whole-run state, approvals, operator services, provider reconciliation
and backend migration remain required before activation.

The full cross-repository acceptance matrix passed all six paper groups (261
tests, including both offline paper fixtures) and 156 engine tests before the
latest restoration tests. Paper fixtures still use the file backend. No paid
provider/model pilot was restarted.

After the restoration implementation and process-kill test, the production
build passed (runtime digest prefix `35a88d1c73c9`), the full suite passed 1,027
tests with 1 skipped, and the refreshed engine-only matrix passed 161 tests.
Dashboard build and its 93 tests passed. Whitespace checks passed. These gates
do not change the public-backend or live-pilot limitations above.
