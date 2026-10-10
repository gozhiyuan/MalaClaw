import crypto from "node:crypto";
import { z } from "zod";
import { loadFlowState, saveFlowState, appendEvent, type FlowState, type UnitState } from "./state.js";
import { acquireFlowLock, releaseFlowLock } from "./lock.js";
import type { StageRunRequest } from "./runtimes/base.js";
import { assertFileFlowExecution } from "./flow-context.js";

/** Same run authority, not a second provider ledger or scheduler. */
export function remoteSubmissionHooks(workspaceDir: string, state: FlowState, unit: UnitState,
  command: StageRunRequest["command"]): Pick<StageRunRequest, "beforeRemoteSubmit" | "persistRemoteJob"> {
  return {
    beforeRemoteSubmit: async () => {
      if (unit.remoteSubmissionIntent) throw new Error("Remote submission requires reconciliation");
      if (!command) throw new Error("Remote submission has no adapter command");
      unit.remoteSubmissionIntent = { id: crypto.randomUUID(), at: new Date().toISOString(), command };
      await saveFlowState(workspaceDir, state);
    },
    persistRemoteJob: async handle => {
      unit.remoteJob = handle;
      delete unit.remoteSubmissionIntent;
      await saveFlowState(workspaceDir, state);
    },
  };
}

const Decision = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("job_found"), adapter: z.string().trim().min(1), jobId: z.string().trim().min(1) }).strict(),
  z.object({ outcome: z.literal("not_submitted") }).strict(),
]);
export type RemoteReconciliationDecision = z.infer<typeof Decision>;

/** Explicit operator attestation AFTER checking the provider, never an LLM
 * inference from a missing handle. Does not certify artifacts or release review
 * gates. Exact intent identity and the coordinator lock fence stale decisions. */
export async function reconcileRemoteSubmission(workspaceDir: string, unitKey: string, intentId: string,
  input: RemoteReconciliationDecision, reason: string): Promise<FlowState> {
  assertFileFlowExecution(workspaceDir);
  const decision = Decision.parse(input);
  z.string().trim().min(1).parse(reason);
  const reasonDigest = crypto.createHash("sha256").update(reason).digest("hex");
  const lock = await acquireFlowLock(workspaceDir, "remote-reconciliation");
  try {
    const state = await loadFlowState(workspaceDir);
    if (!state) throw new Error("No flow state found");
    if (state.status === "running") throw new Error("Recover or stop the coordinator before remote reconciliation");
    const unit = state.units[unitKey];
    if (!unit) throw new Error("Unknown remote unit");
    const previous = unit.remoteReconciliations?.find(item => item.intentId === intentId);
    if (previous) {
      if (previous.outcome !== decision.outcome || previous.reasonDigest !== reasonDigest
        || previous.adapter !== (decision.outcome === "job_found" ? decision.adapter : undefined)
        || previous.jobId !== (decision.outcome === "job_found" ? decision.jobId : undefined))
        throw new Error("Remote reconciliation identity already has a different decision");
      return state;
    }
    const intent = unit.remoteSubmissionIntent;
    if (!intent || intent.id !== intentId || unit.remoteJob)
      throw new Error("Remote submission intent changed or already has a handle; inspect current state");
    if (decision.outcome === "job_found") {
      unit.remoteJob = { adapter: decision.adapter, jobId: decision.jobId, status: "submitted",
        submittedAt: intent.at, command: intent.command };
    }
    const at = new Date().toISOString();
    (unit.remoteReconciliations ??= []).push({ intentId, outcome: decision.outcome, reasonDigest, at,
      ...(decision.outcome === "job_found" ? { adapter: decision.adapter, jobId: decision.jobId } : {}) });
    delete unit.remoteSubmissionIntent;
    // A decision resolves external identity only. Failed units still require
    // the normal explicit retry; cancelled flows still require resume.
    await saveFlowState(workspaceDir, state);
    await appendEvent(workspaceDir, { type: "remote_submission_reconciled", key: unitKey, intentId, outcome: decision.outcome });
    return state;
  } finally { await releaseFlowLock(workspaceDir, lock); }
}
