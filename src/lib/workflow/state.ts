import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import { StageRunOutcome, type WorkflowDef } from "../schema.js";
import { Block } from "./blocks.js";
import { RunPin } from "./pinning.js";
import { VerificationRequest } from "./verifications.js";
import { ContractOutcome, ExecutionOutcome } from "./outcomes.js";
import { ObjectiveProgress } from "./stagnation.js";
import { workflowHash } from "./hash.js";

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
  /** The attempt this measurement ran for. A value from an earlier attempt
   * describes an earlier workspace and must not accept a later repair. */
  measuredForInvocation: z.string().optional(),
  /** What this unit's declared measurements reported on the PREVIOUS attempt,
   * which is the before-state must_improve compares against. */
  priorObserved: z.record(z.number().finite()).optional(),
  /** Verification requests this attempt issued, keyed by criterion. Only a
   * result carrying one of these request ids can satisfy this attempt. */
  verificationRequests: z.record(VerificationRequest).optional(),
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
});
export type UnitState = z.infer<typeof UnitState>;

export const PendingApproval = z.object({
  id: z.string(),
  kind: z.enum(["human", "budget"]).default("human"),
  stageId: z.string(),
  stepId: z.string().optional(),
  itemId: z.string().optional(),
  artifacts: z.array(z.string()).default([]),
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
  /** Product-level lifecycle phases derived from stage metadata. Units remain
   * the scheduling source of truth; this roll-up is durable observability for
   * operators and downstream dashboards. */
  phases: z.record(z.enum(["pending", "running", "succeeded", "failed"])).default({}),
  phaseCatalog: z.array(z.object({ id: z.string(), title: z.string(), description: z.string().optional() }).strict()).default([]),
  pendingApprovals: z.array(PendingApproval).default([]),
  /** Attempt-level consumption (all attempts, including failed ones). */
  telemetry: z
    .object({
      recordedTokens: z.number().default(0),
      activeMs: z.number().default(0),
    })
    .default({ recordedTokens: 0, activeMs: 0 }),
  foreachItems: z.record(z.array(z.string())).default({}),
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

/** Kept in a separate file from state.json so a dashboard/CLI request cannot
 * race an engine save while a worker is running. */
export const FlowControl = z.object({
  action: z.enum(["pause", "cancel"]),
  requestedAt: z.string().datetime(),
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
function statePath(workspaceDir: string): string {
  return path.join(flowDir(workspaceDir), "state.json");
}
function eventsPath(workspaceDir: string): string {
  return path.join(flowDir(workspaceDir), "events.jsonl");
}
function controlPath(workspaceDir: string): string {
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

export async function initFlowState(workflow: WorkflowDef, workspaceDir: string): Promise<FlowState> {
  const units: Record<string, UnitState> = {};
  const phases: Record<string, "pending"> = {};
  for (const stage of workflow.stages) {
    units[stage.id] = UnitState.parse({ phase: stage.phase });
    if (stage.phase) phases[stage.phase] = "pending";
  }
  const state: FlowState = FlowState.parse({
    irVersion: workflow.ir_version,
    workflowHash: workflowHash(workflow),
    units,
    phases,
    phaseCatalog: workflow.phase_catalog ?? [],
    updatedAt: new Date().toISOString(),
  });
  await saveFlowState(workspaceDir, state);
  return state;
}

export async function saveFlowState(workspaceDir: string, state: FlowState): Promise<void> {
  state.updatedAt = new Date().toISOString();
  await fs.mkdir(flowDir(workspaceDir), { recursive: true });
  // A scheduler or machine crash must leave either the previous complete
  // snapshot or the new complete snapshot. Writing state.json in place can
  // expose a truncated JSON document to the dashboard/recovery CLI.
  const target = statePath(workspaceDir);
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Missing state = fresh workspace (null). A PRESENT but unparseable state
 *  file is corruption and throws loudly — silently re-initializing wiped a
 *  live flagship run's unit records after a hand-edit introduced nulls. */
export async function loadFlowState(workspaceDir: string): Promise<FlowState | null> {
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

export async function appendEvent(workspaceDir: string, event: FlowEvent): Promise<void> {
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

export async function readEvents(workspaceDir: string): Promise<FlowEvent[]> {
  try {
    const raw = await fs.readFile(eventsPath(workspaceDir), "utf-8");
    return raw
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as FlowEvent);
  } catch {
    return [];
  }
}

export async function readFlowControl(workspaceDir: string): Promise<FlowControl | null> {
  try {
    return FlowControl.parse(JSON.parse(await fs.readFile(controlPath(workspaceDir), "utf-8")));
  } catch {
    return null;
  }
}

export async function requestFlowControl(workspaceDir: string, action: FlowControl["action"]): Promise<FlowControl> {
  const control = FlowControl.parse({ action, requestedAt: new Date().toISOString() });
  await fs.mkdir(flowDir(workspaceDir), { recursive: true });
  await fs.writeFile(controlPath(workspaceDir), JSON.stringify(control, null, 2), "utf-8");
  await appendEvent(workspaceDir, { type: `operator_${action}_requested` });
  return control;
}

export async function clearFlowControl(workspaceDir: string): Promise<void> {
  await fs.rm(controlPath(workspaceDir), { force: true });
}
