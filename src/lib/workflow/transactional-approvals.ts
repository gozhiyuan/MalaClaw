import path from "node:path";
import { FlowState, PendingApproval, StaleFlowStateError } from "./state.js";
import { ReviewResponse, validateReviewResponse } from "./human-review.js";
import { ArtifactPath } from "./artifact-paths.js";
import { AcceptedArtifactInputs, captureArtifactSnapshot, artifactSnapshotIsCurrent } from "./artifact-snapshot.js";
import { AcceptedApprovalRecord } from "./accepted-approval-record.js";
import { putFlowSnapshot } from "./transactional-flow-persistence.js";
import { createTaskWorkspace, destroyTaskWorkspace } from "./task-workspace.js";
import type { ArtifactRevisions } from "./artifact-revisions.js";
import type { ExecutionStore, ExecutionTransaction } from "./execution-store.js";
import { canonicalJson } from "./canonical.js";

function run(tx: ExecutionTransaction, generation: number): FlowState {
  const stored = tx.get("runs", "flow");
  const state = FlowState.parse(stored.value);
  if (stored.revision !== generation || state.generation !== generation)
    throw new StaleFlowStateError(stored.revision, generation);
  return state;
}
const unitKey = (question: PendingApproval) => question.stepId && question.itemId
  ? `${question.stageId}.${question.stepId}[${question.itemId}]` : question.stageId;

/** Internal operator service, sharing run/attempt/artifact authority. It does
 * not schedule work, write canonical projections or authorize budget spend. */
export class TransactionalApprovals {
  constructor(private readonly store: ExecutionStore, private readonly revisions: ArtifactRevisions,
    private readonly workspaceDir: string, private readonly now: () => number = Date.now) {}

  read(id: string): { revision: number; record: AcceptedApprovalRecord } | null {
    return this.store.transaction(tx => {
      const stored = tx.get("approvals", id);
      return stored.value === null ? null : { revision: stored.revision, record: AcceptedApprovalRecord.parse(stored.value) };
    });
  }

  withdraw(id: string, expectedApprovalRevision: number, expectedGeneration: number, reason: string): FlowState {
    if (!reason.trim()) throw new Error("Withdrawing a review requires an operator reason");
    return this.store.transaction(tx => {
      const state = run(tx, expectedGeneration);
      const stored = tx.get("approvals", id);
      const record = AcceptedApprovalRecord.parse(stored.value);
      if (stored.revision !== expectedApprovalRevision || record.status === "withdrawn") throw new Error("Review request revision changed");
      const active = tx.get<{ id: string; revision: number }>("controls", `review_active:${record.unit_key}`);
      if (active.value?.id !== id || active.value.revision !== stored.revision) throw new Error("Review is no longer current for this unit");
      if (record.workflow_hash !== state.workflowHash || record.ir_version !== state.irVersion || record.pin_digest !== state.pinDigest)
        throw new Error("Review belongs to a different run identity");
      const unit = state.units[record.unit_key];
      if (!unit || (unit.acceptedApproval && unit.acceptedApproval.id !== id)) throw new Error("Review is no longer current for this unit");
      state.pendingApprovals = state.pendingApprovals.filter(question => question.id !== id);
      unit.approvalGranted = false;
      delete unit.acceptedApproval;
      if (state.status === "paused_for_approval" && !state.pendingApprovals.length) state.status = "idle";
      const revision = tx.put("approvals", id, stored.revision, AcceptedApprovalRecord.parse({ ...record, status: "withdrawn", withdrawal_reason: reason }));
      tx.put("controls", `review_active:${record.unit_key}`, active.revision, { id, revision });
      const at = new Date(this.now()).toISOString();
      putFlowSnapshot(tx, state, [{ type: "accepted_review_withdrawn", key: id, unit: record.unit_key, ts: at }], at);
      return state;
    });
  }

  request(input: PendingApproval, expectedGeneration: number): PendingApproval {
    const question = PendingApproval.parse(JSON.parse(canonicalJson(PendingApproval.parse(input))));
    if (question.kind !== "human") throw new Error("Artifact review cannot authorize budget spend");
    if (question.reviewSnapshot || question.acceptedReviewSnapshot || question.acceptedApprovalRevision)
      throw new Error("Review bindings are engine-owned, not caller-supplied");
    const key = unitKey(question);
    const reads = [...question.artifacts];
    if (question.request?.response_schema_ref) {
      const schema = ArtifactPath.parse(question.request.response_schema_ref);
      reads.push(schema);
      // Schema-local transitive dependencies must be captured too. References
      // outside this scope require explicitly declared related artifacts and
      // otherwise fail validation; no canonical-workspace fallback is allowed.
      const directory = path.posix.dirname(schema);
      reads.push(directory === "." ? "*" : `${directory}/**`);
    }
    for (const pattern of reads) {
      ArtifactPath.parse(pattern);
      if (pattern.includes("{{")) throw new Error("Review artifacts must be resolved before requesting approval");
    }
    return this.store.transaction(tx => {
      const state = run(tx, expectedGeneration);
      if (!state.units[key]) throw new Error("Review unit is absent from this run");
      const existing = tx.get("approvals", question.id);
      if (existing.revision !== 0) throw new Error("Approval identity was already used; issue a new question id");
      if (state.pendingApprovals.some(item => unitKey(item) === key)) throw new Error("Unit already has a pending approval");
      const snapshot = captureArtifactSnapshot(tx, { unitKey: key, reads, writes: [], owns: [] });
      const revision = tx.put("approvals", question.id, 0, AcceptedApprovalRecord.parse({ version: 1,
        unit_key: key, workflow_hash: state.workflowHash, ir_version: state.irVersion,
        ...(state.pinDigest === undefined ? {} : { pin_digest: state.pinDigest }),
        question, snapshot, status: "pending" }));
      const pending = PendingApproval.parse({ ...question, acceptedReviewSnapshot: snapshot, acceptedApprovalRevision: revision });
      const active = tx.get("controls", `review_active:${key}`);
      tx.put("controls", `review_active:${key}`, active.revision, { id: question.id, revision });
      state.pendingApprovals.push(pending);
      state.units[key].approvalGranted = false;
      delete state.units[key].acceptedApproval;
      delete state.units[key].approvedArtifactSnapshot;
      state.status = "paused_for_approval";
      const at = new Date(this.now()).toISOString();
      putFlowSnapshot(tx, state, [{ type: "accepted_review_requested", key: question.id, unit: key, ts: at }], at);
      return pending;
    });
  }

  async decide(id: string, expectedApprovalRevision: number, expectedGeneration: number,
    input: unknown): Promise<{ state: FlowState; response: ReviewResponse }> {
    const response = ReviewResponse.parse(input);
    const question = this.store.transaction(tx => {
      const stored = tx.get("approvals", id);
      if (stored.revision !== expectedApprovalRevision) throw new Error("Review request revision changed");
      return AcceptedApprovalRecord.parse(stored.value);
    });
    if (question.status !== "pending") throw new Error("Review already has a decision; do not repeat or overwrite it");
    const artifacts = new AcceptedArtifactInputs(question.snapshot, this.revisions);
    const workspace = await createTaskWorkspace(this.workspaceDir,
      { unitKey: question.unit_key, reads: question.snapshot.reads, writes: [], owns: [] },
      { invocationId: `review:${id}`, snapshotId: question.snapshot.digest, inputSource: artifacts });
    try {
      const problems = await validateReviewResponse(workspace.root, question.question.request, response);
      if (problems.length) throw new Error(`Review response does not satisfy the request: ${problems.join("; ")}`);
    } finally { await destroyTaskWorkspace(workspace); }
    const hashes = Object.fromEntries(question.snapshot.entries.filter(entry => entry.blob)
      .map(entry => [entry.path, `sha256:${entry.blob!.digest}`]));
    for (const [name, hash] of Object.entries(response.reviewed_artifact_hashes))
      if (hashes[name] !== hash) throw new Error("Supplied reviewed hashes do not match accepted review revisions");
    response.reviewed_artifact_hashes = hashes;
    response.responded_at = new Date(this.now()).toISOString();
    return this.store.transaction(tx => {
      const state = run(tx, expectedGeneration);
      const stored = tx.get("approvals", id);
      const current = AcceptedApprovalRecord.parse(stored.value);
      if (stored.revision !== expectedApprovalRevision || current.status !== "pending"
        || current.snapshot.digest !== question.snapshot.digest) throw new Error("Review request revision changed");
      const active = tx.get<{ id: string; revision: number }>("controls", `review_active:${current.unit_key}`);
      if (active.value?.id !== id || active.value.revision !== stored.revision) throw new Error("Review is no longer current for this unit");
      if (current.workflow_hash !== state.workflowHash || current.ir_version !== state.irVersion || current.pin_digest !== state.pinDigest)
        throw new Error("Review belongs to a different run identity");
      const index = state.pendingApprovals.findIndex(item => item.id === id);
      if (index < 0 || state.pendingApprovals[index].acceptedApprovalRevision !== stored.revision
        || state.pendingApprovals[index].acceptedReviewSnapshot?.digest !== current.snapshot.digest)
        throw new Error("Pending review projection does not match its authoritative request");
      if (canonicalJson(state.pendingApprovals[index]) !== canonicalJson(PendingApproval.parse({ ...current.question,
        acceptedReviewSnapshot: current.snapshot, acceptedApprovalRevision: stored.revision })))
        throw new Error("Pending review question changed from its authoritative request");
      if (!artifactSnapshotIsCurrent(tx, current.snapshot)) throw new Error("Accepted review revisions changed; issue a new question");
      const revision = tx.put("approvals", id, stored.revision, { ...current, status: response.outcome, response });
      tx.put("controls", `review_active:${current.unit_key}`, active.revision, { id, revision });
      const unit = state.units[current.unit_key];
      if (!unit) throw new Error("Reviewed unit is absent");
      state.pendingApprovals.splice(index, 1);
      unit.approvalGranted = response.outcome === "approve";
      delete unit.acceptedApproval;
      if (response.outcome === "approve") unit.acceptedApproval = { id, revision, snapshot: current.snapshot };
      else if (response.outcome === "revise") {
        unit.status = "pending";
        unit.attempts = 0;
        unit.extraRounds = (unit.extraRounds ?? 0) + 1;
        delete unit.lastError;
      } else { unit.status = "failed"; unit.lastError = "operator rejected reviewed revision"; }
      if (!state.pendingApprovals.length) state.status = response.outcome === "reject" ? "failed" : "idle";
      const at = response.responded_at!;
      putFlowSnapshot(tx, state, [{ type: "accepted_review_decided", key: id, unit: current.unit_key,
        outcome: response.outcome, ts: at }], at);
      return { state, response };
    });
  }
}
