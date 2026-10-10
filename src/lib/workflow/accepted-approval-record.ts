import { z } from "zod";
import { PendingApproval, type FlowState } from "./state.js";
import { ReviewResponse } from "./human-review.js";
import { ArtifactSnapshot, artifactSnapshotIsCurrent } from "./artifact-snapshot.js";
import type { ExecutionTransaction } from "./execution-store.js";
import { canonicalJson } from "./canonical.js";

export const AcceptedApprovalRecord = z.object({
  version: z.literal(1), unit_key: z.string().min(1), workflow_hash: z.string(),
  ir_version: z.number().int().positive(), pin_digest: z.string().optional(),
  question: PendingApproval, snapshot: ArtifactSnapshot,
  status: z.enum(["pending", "approve", "revise", "reject", "withdrawn"]),
  response: ReviewResponse.optional(),
  withdrawal_reason: z.string().min(1).optional(),
}).strict().superRefine((record, ctx) => {
  const questionKey = record.question.stepId && record.question.itemId
    ? `${record.question.stageId}.${record.question.stepId}[${record.question.itemId}]` : record.question.stageId;
  if (record.question.kind !== "human" || questionKey !== record.unit_key || record.snapshot.unit_key !== record.unit_key
    || record.snapshot.writes.length || record.snapshot.owns.length
    || record.question.reviewSnapshot || record.question.acceptedReviewSnapshot || record.question.acceptedApprovalRevision)
    ctx.addIssue({ code: "custom", message: "Accepted review identity or read-only grant is invalid" });
  if (record.status === "pending" ? record.response !== undefined
    : record.status === "withdrawn" ? !record.withdrawal_reason : record.response?.outcome !== record.status)
    ctx.addIssue({ code: "custom", message: "Accepted review status and decision do not match" });
  if (record.response) {
    const hashes = Object.fromEntries(record.snapshot.entries.filter(entry => entry.blob)
      .map(entry => [entry.path, `sha256:${entry.blob!.digest}`]));
    if (canonicalJson(hashes) !== canonicalJson(record.response.reviewed_artifact_hashes))
      ctx.addIssue({ code: "custom", message: "Decision hashes do not match the accepted review snapshot" });
  }
});
export type AcceptedApprovalRecord = z.infer<typeof AcceptedApprovalRecord>;

/** A flag is a projection, never permission by itself. Check the decision's
 * immutable store revision and exact accepted artifact footprint at admission. */
export function assertAcceptedApprovalsCurrent(tx: ExecutionTransaction, state: FlowState): void {
  for (const [key, unit] of Object.entries(state.units)) {
    if (!unit.approvalGranted) continue;
    if (!unit.acceptedApproval) throw new Error("Transactional human approval requires an accepted revision-bound decision");
    const reference = unit.acceptedApproval;
    const stored = tx.get("approvals", reference.id);
    const record = AcceptedApprovalRecord.parse(stored.value);
    const active = tx.get<{ id: string; revision: number }>("controls", `review_active:${key}`).value;
    if (stored.revision !== reference.revision || record.unit_key !== key || record.status !== "approve"
      || active?.id !== reference.id || active.revision !== reference.revision || record.question.id !== reference.id
      || record.workflow_hash !== state.workflowHash || record.ir_version !== state.irVersion
      || record.pin_digest !== state.pinDigest || record.snapshot.digest !== reference.snapshot.digest)
      throw new Error("Accepted approval identity does not match the run and reviewed revision");
    if (!artifactSnapshotIsCurrent(tx, record.snapshot))
      throw new Error("Accepted review revisions changed; a new human decision is required");
  }
}
