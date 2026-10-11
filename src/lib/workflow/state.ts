import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import { StageRunOutcome, type WorkflowDef } from "../schema.js";
import { Block } from "./blocks.js";
import { RunPin, pinDigest } from "./pinning.js";
import { VerificationRequest } from "./verifications.js";
import { ContractOutcome, ExecutionOutcome } from "./outcomes.js";
import { ObjectiveProgress } from "./stagnation.js";
import { workflowHash } from "./hash.js";
import { withFileLock } from "./file-lock.js";
import type { FlowPersistence } from "./flow-persistence.js";
import { ReviewSnapshot } from "./review-snapshot.js";
import { ArtifactSnapshot } from "./artifact-snapshot.js";
import { registerFileFlowPersistence, scopedFlowPersistence } from "./flow-context.js";

export { workflowHash };

export const UnitState = z.object({
  status: z.enum(["pending", "running", "succeeded", "skipped", "failed"]).default("pending"),
  /** Product-defined lifecycle phase copied from the exact unit specification
   * so dynamically materialized work remains groupable without re-inferring. */
  phase: z.string().regex(/^[a-z][a-z0-9_-]*$/).optional(),
  attempts: z.number().int().default(0),
  /** Completed revision rounds (max_rounds/stop_when loops). */
  rounds: z.number().int().default(0),
  /** Extra rounds granted by explicit operator `revise` responses, on top of
   * the manifest's max_rounds. Kept separate so the round history stays
   * truthful and one revise grants exactly one more round — never a full
   * reset of the stage's declared budget. */
  extraRounds: z.number().int().nonnegative().optional(),
  /** Did the unit RUN? Independent of whether its contract was satisfied. */
  executionOutcome: ExecutionOutcome.optional(),
  /** Was its quality objective met? `not_applicable` for a unit that has none —
   * which is different from, and must not be reported as, success. */
  contractOutcome: ContractOutcome.optional(),
  /** The attempt this state belongs to, so a journal entry can be matched to it. */
  invocationId: z.string().optional(),
  /** Per-objective progress, keyed by objectiveKey. Scoped so progress against
   * one objective cannot reset the stagnation counter of another. */
  objectiveProgress: z.record(ObjectiveProgress).default({}),
  /** What a measurement unit's envelope actually appended, keyed by
   * metric+scope. The contract is judged on THESE values — the records this
   * round's measurement produced — never on a re-query that could pick up an
   * unrelated newer observation. */
  observedValues: z.record(z.number().finite()).optional(),
  /** Metrics its envelope reported as unavailable or deferred. Unknown is not
   * zero and must never read as a satisfied objective. */
  observedUnavailable: z.array(z.string().min(1)).default([]),
  observedPending: z.array(z.string().min(1)).default([]),
  /** The OBJECTIVE each observation was taken against, keyed the same way.
   *
   * The evaluator that produced a value is the only thing that knows what the
   * value had to be: a scope-varying objective can have a different configured
   * minimum at every scope it is asked about, and a metric-wide
   * default would judge every scope against one number. Keeping only the
   * numbers meant a materializer was handed observations with no targets and
   * correctly refused to invent them, so a real scoped finding failed with
   * "target missing" while the evaluator that produced the exact target was
   * two steps upstream. */
  observedTargets: z.record(z.object({
    operator: z.enum(["at_least", "at_most", "equals"]),
    target: z.number().finite(),
    tolerance: z.number().nonnegative().optional(),
    direction: z.enum(["maximize", "minimize"]).optional(),
  }).strict()).optional(),
  /** The attempt this measurement ran for. A value from an earlier attempt
   * describes an earlier workspace and must not accept a later repair. */
  measuredForInvocation: z.string().optional(),
  /** Why this unit is being run again, when something other than the scheduler
   * asked for it — a baseline, post-effect or re-measure pass of the contract
   * cycle, or a producer re-dispatched because a consumer needs its output.
   * Part of the unit's idempotency identity: two passes of one attempt are two
   * distinct pieces of work, and keying them alike made the second refuse
   * itself as already claimed. Durable, so a resume recomputes the same key
   * for the same pass; cleared once the pass is over, so the unit returns to
   * its plain identity when the scheduler reaches it in graph order. */
  rerunPass: z.string().optional(),
  /** Pre-effect baselines this unit has already taken, by stamp.
   *
   * A dispatcher records here, durably, that it measured before compiling a
   * contract. Recording it on the MEASUREMENT unit does not work: that unit
   * also runs in graph order and overwrites its own marker, after which a run
   * resumed from a pause would baseline again — recomputing the first
   * baseline's idempotency key, which its claim then refuses. */
  baselinedFor: z.array(z.string()).optional(),
  /** What this unit's declared measurements reported on the PREVIOUS attempt,
   * which is the before-state must_improve compares against. */
  priorObserved: z.record(z.number().finite()).optional(),
  /** Verification requests this attempt issued, keyed by criterion. Only a
   * result carrying one of these request ids can satisfy this attempt. */
  verificationRequests: z.record(VerificationRequest).optional(),
  /** Paths this attempt actually committed to the canonical workspace, so
   * recovery and a later reader know what landed without re-deriving it. */
  committedEffects: z.array(z.string().min(1)).default([]),
  /** Digest of the declared inputs this attempt ran against. A checkpoint
   * carrying an invocation id instead says which attempt ran, not what it ran
   * ON — so a resume cannot tell whether the inputs moved underneath it. */
  inputDigest: z.string().optional(),
  /** Digest of the declared files the unit actually read before producing its
   * outputs.  Unlike `inputDigest`, which also binds prompt/model/workflow
   * identity for idempotency, this is a reusable producer-time dependency
   * snapshot for downstream domain measurements. */
  readDigest: z.string().optional(),
  /** Fingerprint of the last DETERMINISTIC contract failure: the declared
   * inputs it ran against, and the finding codes it produced.
   *
   * A script stage that failed deterministically will fail identically on the
   * next attempt unless something it reads has changed. Spending the rest of
   * the retry budget re-running it produces the same error three times and
   * delays the diagnosis by however long the stage takes. */
  lastDeterministicFailure: z.object({
    readDigest: z.string().min(1),
    codes: z.array(z.string().min(1)),
  }).strict().optional(),
  /** Digest of the exact prompt issued for this producer attempt.  Kept as a
   * digest so provenance can bind the invocation without duplicating prompt
   * content into control-plane state or downstream task workspaces. */
  promptDigest: z.string().optional(),
  /** The kernel's stable name for the corrective lineage this unit belongs to:
   * its dispatch stage plus the findings it answers. Recorded on the unit so
   * the diagnosis that follows a failure can bind its decision to something a
   * regenerated action plan cannot rename. */
  directiveLineage: z.string().optional(),
  /** The domain's identifier for the materialized attempt this unit is running,
   * echoed back when the kernel reports its judgment. Opaque here. */
  attemptRef: z.string().optional(),
  /** The idempotency claim this attempt took. Recorded so recovery can ask
   * whether an interrupted attempt in the journal is the same work the next
   * run is about to start, without re-deriving the key formula. */
  idempotencyKey: z.string().optional(),
  /** For a fan-out stage: one id for the batch its items produced, identifying
   * the BYTES they committed. For a unit that reads those outputs: the batch
   * snapshot it reduced. A join that cannot name what it joined cannot tell a
   * complete fan-out from a partial one. */
  joinSnapshot: z.string().optional(),
  /** Engine-allocated completion order, monotonic for the life of the run.
   * A sequence regenerated per index build reorders itself whenever the set of
   * finished units changes. */
  completedSequence: z.number().int().nonnegative().optional(),
  /** The unit deferred to a later round waiting on a verification result.
   * Re-entering it must resolve that result, not repeat the mutation whose
   * effects are already committed. */
  awaitingVerification: z.boolean().optional(),
  /** A corrective path a contract action designated. While it stands the unit
   * refuses to run, so a resume cannot quietly repeat the attempt the kernel
   * just refused. `requires` names either a stage that must succeed first or
   * the literal `different_strategy`. */
  correctiveGate: z.object({
    requires: z.string().min(1),
    outcome: ContractOutcome,
    since: z.number().int().nonnegative().default(0),
  }).strict().optional(),
  lastOutcome: StageRunOutcome.optional(),
  lastError: z.string().optional(),
  retryAt: z.string().datetime().optional(),
  requestedRuntime: z.string().optional(),
  actualRuntime: z.string().optional(),
  requestedModel: z.string().optional(),
  actualModel: z.string().optional(),
  requestedModelReasoningEffort: z.string().optional(),
  actualModelReasoningEffort: z.string().optional(),
  approvalGranted: z.boolean().default(false),
  approvedArtifactSnapshot: ReviewSnapshot.optional(),
  acceptedApproval: z.object({ id: z.string().min(1), revision: z.number().int().positive(), snapshot: ArtifactSnapshot }).strict().optional(),
  budgetApproved: z.boolean().default(false),
  skipReason: z.string().optional(),
  /** Last operator response for this unit, mirrored from the immutable
   * reviews/responses/<approval-id>.json artifact so the next attempt can
   * inject it without re-reading the file. */
  reviewResponse: z.object({
    approvalId: z.string(),
    outcome: z.enum(["approve", "reject", "revise"]),
    feedback: z.string().optional(),
    choice: z.string().optional(),
    structured: z.record(z.unknown()).optional(),
    respondedAt: z.string(),
    /** Workspace-relative path to the durable response artifact. */
    artifact: z.string(),
  }).optional(),
  /** Opaque remote-job handle supplied by a declared adapter. It stays in
   * flow state so a restart never resubmits an already accepted GPU job. */
  remoteJob: z.object({
    adapter: z.string().min(1),
    jobId: z.string().min(1),
    status: z.enum(["submitted", "queued", "running", "succeeded", "failed", "cancelled"]),
    submittedAt: z.string().datetime(),
    /** Persist the complete adapter invocation so `flow cancel` can cancel a
     * paused remote job even when no scheduler process remains alive. */
    command: z.object({ cmd: z.string().min(1), args: z.array(z.string()).default([]) }).strict().optional(),
  }).optional(),
  /** Saved before remote submission. Absence of a receipt is not proof that
   * the provider did not process it; retry/recovery must retain this intent. */
  remoteSubmissionIntent: z.object({ id: z.string().min(1), at: z.string().datetime(),
    command: z.object({ cmd: z.string().min(1), args: z.array(z.string()) }).strict(),
  }).strict().optional(),
  remoteReconciliations: z.array(z.object({ intentId: z.string().min(1),
    outcome: z.enum(["job_found", "not_submitted"]), reasonDigest: z.string().min(1),
    adapter: z.string().optional(), jobId: z.string().optional(), at: z.string().datetime(),
  }).strict()).optional(),
});
export type UnitState = z.infer<typeof UnitState>;

export const PendingApproval = z.object({
  id: z.string(),
  kind: z.enum(["human", "budget"]).default("human"),
  stageId: z.string(),
  stepId: z.string().optional(),
  itemId: z.string().optional(),
  artifacts: z.array(z.string()).default([]),
  reviewSnapshot: ReviewSnapshot.optional(),
  acceptedReviewSnapshot: ArtifactSnapshot.optional(),
  acceptedApprovalRevision: z.number().int().positive().optional(),
  /** The structured question, when the unit declared one. Additive: approvals
   * written before this field existed still parse. */
  request: z.object({
    question: z.string(),
    choices: z.array(z.string()).optional(),
    response_schema_ref: z.string().optional(),
    related_artifacts: z.array(z.string()).default([]),
  }).optional(),
});
export type PendingApproval = z.infer<typeof PendingApproval>;

export const FlowState = z.object({
  /** Schema version of THIS state file. */
  version: z.number().default(1),
  /** Monotonic write counter for THIS state file.
   *
   * Atomic rename makes each snapshot complete; it does not make the sequence
   * of snapshots ordered. Foreach workers save concurrently, and two renames
   * can land in the opposite order to the writes that produced them — leaving
   * an OLDER snapshot as the durable state a crash recovers from. Every save
   * bumps this and refuses to overwrite a generation ahead of the one it read,
   * so a stale writer loses instead of silently winning. */
  generation: z.number().int().nonnegative().default(0),
  /** IR generation of the workflow that produced this state. Defaults to 1 so
   * state files written before the field existed keep loading unchanged. */
  irVersion: z.number().int().min(1).default(1),
  workflowHash: z.string(),
  /** The FULL definition this run is pinned to, not only its digest: a digest
   * alone reports that something drifted without saying what, which is a pause
   * an operator cannot act on. */
  runPin: RunPin.optional(),
  pinDigest: z.string().optional(),
  /** Unresolved contract violations that mark the workspace. Durable, because
   * the state on disk is one nobody decided to keep and a restart must not
   * lose that. */
  blocks: z.array(Block).default([]),
  status: z.enum([
    "idle",
    "running",
    "paused_for_approval",
    "paused_blocker",
    /** Operator-requested safe pause: the current unit finished and the
     * scheduler checkpointed before starting another one. */
    "paused_by_operator",
    /** Operator-requested cancellation. The interrupted unit remains pending
     * and can only resume after an explicit operator action. */
    "cancelled",
    "completed",
    "failed",
  ]).default("idle"),
  units: z.record(UnitState),
  /** Strategy directives diagnosis produced, newest last.
   *
   * A decision has to outlive the pause that follows it: the resume is a
   * separate process, and a directive consumed the moment an instance was
   * materialized was already gone by the time a budget or approval gate paused
   * the run — so the resumed round re-materialized the capability that had
   * just failed. The lifecycle is what fixes that:
   *
   *   available -> claimed -> applied -> resolved
   *
   * `claimed` means a materialization compiled against it; `applied` means the
   * replacement actually reached dispatch, past every approval gate; `resolved`
   * means it produced a judgment. Only `resolved` retires a directive, so every
   * pause in between hands the same decision back to the next materialization.
   *
   * Bound to the plan ITEM rather than to the objective string. The objective a
   * diagnosing model writes is prose it was asked to repeat, and a formatting
   * drift there produced a directive no materialization would ever match; the
   * item id is the kernel's own name for the thing that failed, and it survives
   * an escalation that changes which capability answers for it. */
  diagnoses: z.array(z.object({
    /** The kernel's name for the objective, stamped rather than read back. */
    objective: z.string().min(1),
    /** What the diagnosing unit said the objective was. Kept for an operator
     * reading the journal; never used for matching. */
    statedObjective: z.string().optional(),
    decision: z.string().min(1),
    detail: z.string().default(""),
    next_effect: z.string().min(1).optional(),
    next_capability: z.string().min(1).optional(),
    unitKey: z.string().min(1),
    /** The dispatch item this directive answers for. Grouping only: a planner
     * regenerates the plan each round and may rename or reuse it. */
    itemId: z.string().min(1).optional(),
    /** The kernel's own stable name for what failed.
     *
     * Derived from the dispatch stage and the FINDING ids the failed action
     * answered — the two things a planner cannot rename between rounds and
     * cannot accidentally share with another dispatcher. Binding on the
     * model-generated item id alone meant a regenerated plan could lose the
     * directive silently, or another stage's item could pick it up. */
    lineage: z.string().min(1).optional(),
    at: z.string(),
    status: z.enum(["available", "claimed", "applied", "resolved"]).default("available"),
    /** The action id that materialized against it, once one has. */
    claimedBy: z.string().optional(),
    /** The unit key that materialization produced, which may differ from
     * `unitKey` when the directive escalated to another capability. */
    claimedFor: z.string().optional(),
  }).strict()).default([]),
  /** Allocates completedSequence. Durable, so ordering survives a restart. */
  completionCounter: z.number().int().nonnegative().default(0),
  /** Product-level lifecycle phases derived from stage metadata. Units remain
   * the scheduling source of truth; this roll-up is durable observability for
   * operators and downstream dashboards. */
  phases: z.record(z.enum(["pending", "running", "succeeded", "failed"])).default({}),
  phaseCatalog: z.array(z.object({ id: z.string(), title: z.string(), description: z.string().optional() }).strict()).default([]),
  pendingApprovals: z.array(PendingApproval).default([]),
  /** What the run has actually spent in the units a cost probe reports.
   *
   * Durable and cumulative, because `run_limits` names a budget for the RUN.
   * Without it the affordability check compared every round against the whole
   * ceiling on its own, and ten individually-affordable rounds spent ten times
   * what anybody authorized — each one passing the check that existed to
   * prevent it. Counted from the probe's own projection at the moment the round
   * is admitted: the probe is the only thing that knows what a round of this
   * domain's work costs, and a round that was admitted has been authorized
   * whatever it then does. */
  consumed: z.object({
    model_calls: z.number().nonnegative().default(0),
    renders: z.number().nonnegative().default(0),
  }).strict().default({ model_calls: 0, renders: 0 }),
  /** Cost admissions already charged, by id.
   *
   * A round is admitted before anything is spent, which is correct — and it is
   * also before every approval gate, so a pause and a resume walk the same
   * round through admission twice. Recording the id is what makes the charge
   * idempotent instead of billing one round once per operator decision. */
  admissions: z.array(z.string().min(1)).default([]),
  /** Attempt-level consumption (all attempts, including failed ones). */
  telemetry: z
    .object({
      recordedTokens: z.number().default(0),
      activeMs: z.number().default(0),
      /** Attempts whose spend is unknown: a metered worker that returned no
       * token count, or a worker lost before it could report. Recorded so
       * that unknown usage is never read as zero. */
      unmeteredAttempts: z.array(z.object({
        unit_key: z.string().min(1),
        invocation_id: z.string().min(1).optional(),
        reason: z.enum(["usage_not_reported", "worker_lost"]),
        outcome: z.string().optional(),
        at: z.string().datetime(),
      }).strict()).default([]),
      /** Worker calls already counted above, by dispatch identity. Usage is
       * journaled as an event first; a call whose event survived a crash but
       * whose count did not is replayed exactly once. */
      meteredCalls: z.array(z.string().min(1)).default([]),
    })
    .default({ recordedTokens: 0, activeMs: 0, unmeteredAttempts: [], meteredCalls: [] }),
  foreachItems: z.record(z.array(z.string())).default({}),
  /** How many times each top-level stage was reopened. A reopened unit is
   * deliberately doing finished work again, so this enters its attempt
   * identity: without it the redo computed the very key of the attempt it was
   * redoing and was refused as already attempted. */
  reopenEpochs: z.record(z.number().int().positive()).default({}),
  /** Present only in a forked workspace. Records where this run came from, so
   * a fork's provenance is explicit rather than inferred from a directory
   * name. Absent on ordinary runs. */
  branch: z.object({
    name: z.string().min(1),
    parent_workspace: z.string().min(1),
    parent_workflow_hash: z.string().min(1),
    forked_from_stage: z.string().min(1),
    forked_at: z.string().datetime(),
  }).strict().optional(),
  updatedAt: z.string(),
});
export type FlowState = z.infer<typeof FlowState>;

/** Independent operator record so a dashboard/CLI request cannot be overwritten
 * by an engine state save. The legacy backend keeps it in a separate file. */
export const FlowControl = z.object({
  action: z.enum(["pause", "cancel"]),
  requestedAt: z.string().datetime(),
  requestId: z.string().uuid().optional(),
});
export type FlowControl = z.infer<typeof FlowControl>;

export function flowDir(workspaceDir: string): string {
  return path.join(workspaceDir, ".malaclaw", "flow");
}
export function promptsDir(workspaceDir: string): string {
  return path.join(flowDir(workspaceDir), "prompts");
}
export function logsDir(workspaceDir: string): string {
  return path.join(flowDir(workspaceDir), "logs");
}
export function checkpointsDir(workspaceDir: string): string {
  return path.join(flowDir(workspaceDir), "checkpoints");
}
export function statePath(workspaceDir: string): string {
  return path.join(flowDir(workspaceDir), "state.json");
}
export function eventsPath(workspaceDir: string): string {
  return path.join(flowDir(workspaceDir), "events.jsonl");
}
export function controlPath(workspaceDir: string): string {
  return path.join(flowDir(workspaceDir), "control.json");
}

/** Stable hash of the workflow definition so a changed manifest is detected.
 *  run_limits are excluded: they are operational guardrails, and raising a
 *  limit to resume a paused run must not force --reset (which would wipe
 *  completed-unit state).
 *
 *  ir_version is excluded for a different reason: it is an ADDITIVE field, and
 *  folding it into the hash would change the hash of every manifest that never
 *  declared it — forcing --reset on every in-flight run purely because the
 *  engine gained a version marker. IR-version changes are enforced explicitly
 *  against FlowState.irVersion instead. See docs/workflow-ir.md. */

/** Construct before persistence so a new transactional run has its complete
 * immutable identity at the first commit, never an unbound intermediate run. */
export function createInitialFlowState(workflow: WorkflowDef, pin?: RunPin, updatedAt = new Date().toISOString()): FlowState {
  const binding = pin ? RunPin.parse(pin) : undefined;
  const hash = workflowHash(workflow);
  if (binding && (binding.ir_version !== workflow.ir_version || binding.manifest_digest !== hash))
    throw new Error("Initial run pin does not match the workflow identity");
  const units: Record<string, UnitState> = {};
  const phases: Record<string, "pending"> = {};
  for (const stage of workflow.stages) {
    units[stage.id] = UnitState.parse(stage.phase === undefined ? {} : { phase: stage.phase });
    if (stage.phase) phases[stage.phase] = "pending";
  }
  const state: FlowState = FlowState.parse({
    irVersion: workflow.ir_version,
    workflowHash: hash,
    units,
    phases,
    phaseCatalog: workflow.phase_catalog ?? [],
    updatedAt,
    ...(binding ? { runPin: binding, pinDigest: pinDigest(binding) } : {}),
  });
  return state;
}

export async function initFlowState(workflow: WorkflowDef, workspaceDir: string, pin?: RunPin): Promise<FlowState> {
  const state = createInitialFlowState(workflow, pin);
  await saveFlowState(workspaceDir, state);
  return state;
}

/** Serialises the WRITE, not the caller.
 *
 * Two concurrent savers of one workspace must not interleave read-generation,
 * write, rename — the renames can land in the opposite order to the writes and
 * an older snapshot becomes the durable state. This queue orders THIS process's
 * savers; the file lock inside `writeFlowState` orders every process's.
 *
 * It holds only the tail, and the tail is a plain marker rather than the
 * promise the caller awaits: comparing a stored `p.catch(...)` against `p` is
 * comparing two different promises, so the old cleanup never matched and could
 * delete a newer entry while its save was still running. */
const saveQueues = new Map<string, { last: Promise<unknown> }>();

async function saveFileFlowState(workspaceDir: string, state: FlowState): Promise<void> {
  const key = path.resolve(workspaceDir);
  const queue = saveQueues.get(key) ?? { last: Promise.resolve() };
  saveQueues.set(key, queue);
  const mine = queue.last.then(
    () => writeFlowState(workspaceDir, state),
    () => writeFlowState(workspaceDir, state),
  );
  const lastMarker = mine.catch(() => undefined);
  queue.last = lastMarker;
  try {
    await mine;
  } finally {
    // Dropped only when nothing else queued behind us. `queue.last` is replaced
    // by every later saver, so an unchanged tail means this save was the last
    // one and the entry can go; otherwise the chain stays for whoever is next.
    if (saveQueues.get(key) === queue && queue.last === lastMarker) saveQueues.delete(key);
  }
}

/** Raised when a save would move the durable state backwards. */
export class StaleFlowStateError extends Error {
  constructor(readonly onDisk: number, readonly attempted: number) {
    super(
      `refusing to save flow state at generation ${attempted} over generation ${onDisk}; ` +
      `another writer has advanced it since this state was read`);
    this.name = "StaleFlowStateError";
  }
}

async function writeFlowState(workspaceDir: string, state: FlowState): Promise<void> {
  await fs.mkdir(flowDir(workspaceDir), { recursive: true });
  const target = statePath(workspaceDir);
  // Read the generation, decide, and write — as ONE decision. Outside a lock
  // these are three, and two processes can both read generation N, both write
  // N+1, and the later rename silently wins: the compare-and-set is only a
  // compare-and-set if nothing can land between the compare and the set.
  await withFileLock(`${target}.lock`, {
    holder: `state@${process.pid}`, ttlMs: 30_000, waitMs: 30_000,
  }, async () => {
    const raw = await fs.readFile(target, "utf-8").catch((error: NodeJS.ErrnoException) => {
      // Only "there is no state yet" is an absent generation. Reading a
      // permission or I/O failure as absence lets a corrupt or unreadable state
      // file be overwritten by whatever this caller happens to be holding.
      if (error.code === "ENOENT") return null;
      throw new Error(
        `cannot read ${target} (${error.code ?? String(error)}); refusing to overwrite state ` +
        `that cannot be read`);
    });
    let onDisk = -1;
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw) as { generation?: unknown };
        onDisk = typeof parsed.generation === "number" ? parsed.generation : 0;
      } catch (error) {
        throw new Error(
          `${target} is not parseable JSON ` +
          `(${error instanceof Error ? error.message.split("\n")[0] : String(error)}); ` +
          `refusing to overwrite a corrupt state file`);
      }
    }
    // Generation 0 has never been saved: it is a freshly initialized or
    // explicitly reset state, and replacing whatever is on disk is exactly what
    // it is for. The check applies to a state that was LOADED and is now being
    // written back — the case where two writers raced.
    if ((state.generation ?? 0) > 0 && onDisk > state.generation) {
      throw new StaleFlowStateError(onDisk, state.generation);
    }
    state.generation = Math.max(onDisk, state.generation ?? 0) + 1;
    state.updatedAt = new Date().toISOString();

    // A scheduler or machine crash must leave either the previous complete
    // snapshot or the new complete snapshot. Writing state.json in place can
    // expose a truncated JSON document to the dashboard/recovery CLI.
    const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
      await fs.rename(temporary, target);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  });
}

/** Missing state = fresh workspace (null). A PRESENT but unparseable state
 *  file is corruption and throws loudly — silently re-initializing wiped a
 *  live flagship run's unit records after a hand-edit introduced nulls. */
async function loadFileFlowState(workspaceDir: string): Promise<FlowState | null> {
  let raw: string;
  try {
    raw = await fs.readFile(statePath(workspaceDir), "utf-8");
  } catch (error) {
    // Only "there is no state" means no state. A permission or I/O failure
    // means we could not read it, and returning null there lets the engine
    // reinitialize over a run whose journal, leases and blocks it never saw —
    // the same reasoning that already refuses to reinitialize over invalid
    // state below.
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new Error(
      `Flow state at ${statePath(workspaceDir)} could not be read ` +
      `(${(error as NodeJS.ErrnoException)?.code ?? String(error)}). ` +
      "Refusing to treat an unreadable run as an absent one.",
    );
  }
  try {
    return FlowState.parse(JSON.parse(raw));
  } catch (err) {
    throw new Error(
      `Flow state exists but is invalid (${statePath(workspaceDir)}): ` +
      `${err instanceof Error ? err.message.split("\n")[0] : String(err)}. ` +
      "Fix or remove the file explicitly — refusing to silently reinitialize.",
    );
  }
}

export type FlowEvent = {
  ts?: string;
  type: string;
  key?: string;
  [extra: string]: unknown;
};

async function appendFileEvent(workspaceDir: string, event: FlowEvent): Promise<void> {
  await fs.mkdir(flowDir(workspaceDir), { recursive: true });
  const recorded = { ts: new Date().toISOString(), ...event };
  const line = JSON.stringify(recorded);
  await fs.appendFile(eventsPath(workspaceDir), line + "\n", "utf-8");
  // Local JSONL is authoritative. The exporter is intentionally asynchronous
  // and failure-isolated so telemetry can never pause, fail, or leak into a
  // durable workflow decision.
  // The trailing catch also covers a failed module resolution: without it a
  // dynamic-import rejection would surface as an unhandled rejection and abort
  // the process under `--unhandled-rejections=strict`.
  void import("./telemetry-export.js")
    .then(({ exportTelemetryEvent }) => exportTelemetryEvent(recorded))
    .catch(() => { /* telemetry is best-effort by contract */ });
}

/** The event log, as far as it was durably written. A crash mid-append can
 * tear the final record, which is skipped. Anything else that does not parse
 * is corruption and is reported as such: reading it as an empty log discarded
 * every earlier record, usage accounting included. */
async function readFileEvents(workspaceDir: string): Promise<FlowEvent[]> {
  let raw: string;
  try {
    raw = await fs.readFile(eventsPath(workspaceDir), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = raw.split("\n");
  const events: FlowEvent[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as FlowEvent);
    } catch {
      if (lines.slice(index + 1).every((rest) => !rest.trim())) break;
      throw new Error(`flow event log ${eventsPath(workspaceDir)} is corrupt at line ${index + 1}`);
    }
  }
  return events;
}

async function readFileFlowControl(workspaceDir: string): Promise<FlowControl | null> {
  try {
    return FlowControl.parse(JSON.parse(await fs.readFile(controlPath(workspaceDir), "utf-8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Operator control at ${controlPath(workspaceDir)} is unreadable or invalid; refusing to ignore it`, { cause: error });
  }
}

async function requestFileFlowControl(workspaceDir: string, action: FlowControl["action"]): Promise<FlowControl> {
  const control = FlowControl.parse({ action, requestedAt: new Date().toISOString(), requestId: crypto.randomUUID() });
  await fs.mkdir(flowDir(workspaceDir), { recursive: true });
  const target = controlPath(workspaceDir);
  await withFileLock(`${target}.lock`, { holder: `control@${process.pid}`, ttlMs: 30_000, waitMs: 30_000 }, async () => {
    const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      await fs.writeFile(temporary, JSON.stringify(control, null, 2), "utf-8");
      await fs.rename(temporary, target);
    } finally { await fs.rm(temporary, { force: true }); }
  });
  await appendEvent(workspaceDir, { type: `operator_${action}_requested` });
  return control;
}

async function clearFileFlowControl(workspaceDir: string, expected?: FlowControl | null): Promise<void> {
  await fs.mkdir(flowDir(workspaceDir), { recursive: true });
  const target = controlPath(workspaceDir);
  await withFileLock(`${target}.lock`, { holder: `control@${process.pid}`, ttlMs: 30_000, waitMs: 30_000 }, async () => {
    if (expected !== undefined) {
      const current = await readFileFlowControl(workspaceDir);
      if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error("Operator control changed before acknowledgement");
    }
    await fs.rm(target, { force: true });
  });
}

/** Existing public engine/CLI/dashboard entry points all delegate to this
 * file backend. Transactional selection remains internal until whole-run
 * state, ownership, approval and artifact integration is qualified. */
export function createFileFlowPersistence(workspaceDir: string): FlowPersistence {
  return registerFileFlowPersistence({
    atomicStateEvents: false,
    load: () => loadFileFlowState(workspaceDir),
    save: async (state, events = []) => {
      await saveFileFlowState(workspaceDir, state);
      for (const event of events) await appendFileEvent(workspaceDir, event);
    },
    append: event => appendFileEvent(workspaceDir, event),
    events: () => readFileEvents(workspaceDir),
    control: () => readFileFlowControl(workspaceDir),
    request: action => requestFileFlowControl(workspaceDir, action),
    clear: expected => clearFileFlowControl(workspaceDir, expected),
  });
}

function flowPersistence(workspaceDir: string): FlowPersistence {
  return scopedFlowPersistence(workspaceDir) ?? createFileFlowPersistence(workspaceDir);
}

export async function saveFlowState(workspaceDir: string, state: FlowState, events: readonly FlowEvent[] = []): Promise<void> {
  await flowPersistence(workspaceDir).save(state, events);
}
export async function loadFlowState(workspaceDir: string): Promise<FlowState | null> {
  return flowPersistence(workspaceDir).load();
}
export async function appendEvent(workspaceDir: string, event: FlowEvent): Promise<void> {
  await flowPersistence(workspaceDir).append(event);
}
export async function readEvents(workspaceDir: string): Promise<FlowEvent[]> {
  return flowPersistence(workspaceDir).events();
}
export async function readFlowControl(workspaceDir: string): Promise<FlowControl | null> {
  return flowPersistence(workspaceDir).control();
}
export async function requestFlowControl(workspaceDir: string, action: FlowControl["action"]): Promise<FlowControl> {
  return flowPersistence(workspaceDir).request(action);
}
export async function clearFlowControl(workspaceDir: string, expected?: FlowControl | null): Promise<void> {
  await flowPersistence(workspaceDir).clear(expected);
}
