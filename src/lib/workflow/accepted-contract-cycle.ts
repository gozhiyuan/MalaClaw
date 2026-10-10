import fs from "node:fs/promises";
import path from "node:path";
import { AcceptedArtifactInputs } from "./artifact-snapshot.js";
import { ArtifactRevisions } from "./artifact-revisions.js";
import { DurableBudgets, type BudgetAmounts } from "./durable-budgets.js";
import { startRenewalLoop } from "./lease-heartbeat.js";
import { TransactionalAttempts, type AttemptTicket, type DispatchEffect } from "./transactional-attempts.js";
import { createTaskWorkspace, destroyTaskWorkspace } from "./task-workspace.js";
import { checkpointsDir, controlPath, eventsPath, flowDir, createFileFlowPersistence } from "./state.js";
import { scopedFlowPersistence } from "./flow-context.js";
import { TransactionalFlowPersistence } from "./transactional-flow-persistence.js";
import { resolveWithin } from "./safe-paths.js";
import type { ExecutionStore } from "./execution-store.js";
import type { EffectDeclaration, Transaction } from "./contract-cycle.js";

/** Internal qualification injection. Not a second scheduler or a public
 * backend switch: complete run persistence/selection remains to be wired. */
export type AcceptedExecutionBackend = {
  store: ExecutionStore;
  revisions: ArtifactRevisions;
  effect: DispatchEffect;
  budgetAmounts?: BudgetAmounts;
  heartbeatIntervalMs?: number;
};
export type AcceptedTransactionResources = {
  backend: AcceptedExecutionBackend;
  protocol: TransactionalAttempts;
  ticket: AttemptTicket;
};

export async function assertAcceptedExecutionAuthority(workspaceDir: string, store: ExecutionStore): Promise<void> {
  const repository = scopedFlowPersistence(workspaceDir);
  if (repository && (!(repository instanceof TransactionalFlowPersistence) || !repository.usesExecutionStore(store))) {
    throw new Error("Accepted-revision execution and scoped run persistence must use the same execution store");
  }
  // Probe the physical legacy repository, not the scoped authority. A run in
  // this very store is valid; a file snapshot beside it still needs migration.
  if (await createFileFlowPersistence(workspaceDir).load()) throw new Error("Accepted-revision execution cannot join a legacy file-backed run; explicit migration required");
  const engineRoot = path.dirname(flowDir(workspaceDir));
  const legacy = ["claims", "attempts", "leases", "observations", "verifications"].map(name => path.join(engineRoot, name));
  legacy.push(checkpointsDir(workspaceDir), controlPath(workspaceDir), eventsPath(workspaceDir), path.join(flowDir(workspaceDir), "artifacts"));
  for (const target of legacy) {
    const present = await fs.lstat(target).then(() => true).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (present) throw new Error("Accepted-revision execution found legacy attempt state; explicit migration required");
  }
}

function heartbeat(backend: AcceptedExecutionBackend, protocol: TransactionalAttempts, ticket: AttemptTicket): () => Promise<void> {
  const interval = backend.heartbeatIntervalMs ?? 30_000;
  return startRenewalLoop(async stopped => {
    if (stopped()) return false;
    const progress = backend.store.transaction(tx => {
      const value = tx.get<{ progress_sequence: number }>("leases", ticket.attempt.unit_key).value;
      return value?.progress_sequence ?? 0;
    });
    if (stopped()) return false;
    protocol.renew(ticket, progress, interval * 4, Date.now());
    return true;
  }, interval);
}

export async function beginAcceptedTransaction(
  workspaceDir: string, unit: EffectDeclaration,
  context: { invocationId: string; snapshotId: string; owner: string; leaseTtlMs?: number },
  idempotencyKey: string, backend: AcceptedExecutionBackend,
): Promise<Transaction> {
  await assertAcceptedExecutionAuthority(workspaceDir, backend.store);
  const inputSource = AcceptedArtifactInputs.capture(backend.store, backend.revisions, unit);
  const protocol = new TransactionalAttempts(backend.store);
  const ticket = protocol.prepareWithInputs({ unitKey: unit.unitKey, invocationId: context.invocationId,
    idempotencyKey, inputDigest: context.snapshotId, artifactSnapshot: inputSource.snapshot,
    owner: context.owner, now: Date.now(), ttlMs: context.leaseTtlMs ?? 900_000 });
  let stopHeartbeat = async () => {};
  let workspace: Transaction["workspace"] | undefined;
  try {
    stopHeartbeat = heartbeat(backend, protocol, ticket);
    workspace = await createTaskWorkspace(workspaceDir, unit, {
      invocationId: context.invocationId, snapshotId: context.snapshotId, inputSource,
    });
    if (backend.budgetAmounts) new DurableBudgets(backend.store).reserve(context.invocationId, backend.budgetAmounts);
    protocol.markDispatch(ticket, backend.effect, Date.now());
    return { workspace, token: ticket.lease.token, invocationId: context.invocationId, idempotencyKey,
      stopHeartbeat, unit, accepted: { backend, protocol, ticket } };
  } catch (error) {
    await stopHeartbeat();
    // No adapter dispatch occurs until this function returns. Nevertheless a
    // persisted intent is conservatively uncertain if acknowledgement is lost.
    try {
      const { reservation, dispatched } = backend.store.transaction(tx => ({
        reservation: tx.get("budget_reservations", context.invocationId).value,
        dispatched: tx.get("dispatch_intents", context.invocationId).value,
      }));
      if (reservation !== null && dispatched === null) new DurableBudgets(backend.store).voidBeforeDispatch(context.invocationId);
      protocol.transition(ticket, "failed", { detail: "Task preparation failed before worker execution" }, Date.now());
    }
    finally {
      try { protocol.release(ticket); }
      finally { if (workspace) await destroyTaskWorkspace(workspace); }
    }
    throw error;
  }
}

/** Reconstitute accepted outputs, never run the worker again. The caller must
 * continue the original post-effect measurements/verification before completion. */
export async function resumeAcceptedTransaction(
  workspaceDir: string, unit: EffectDeclaration,
  context: { invocationId: string; snapshotId: string; owner: string; leaseTtlMs?: number; now?: number },
  backend: AcceptedExecutionBackend,
): Promise<Transaction> {
  await assertAcceptedExecutionAuthority(workspaceDir, backend.store);
  const protocol = new TransactionalAttempts(backend.store);
  const { ticket, receipt } = protocol.restoreAccepted({ invocationId: context.invocationId, unit,
    inputDigest: context.snapshotId, owner: context.owner, now: context.now ?? Date.now(), ttlMs: context.leaseTtlMs ?? 900_000 });
  let stopHeartbeat = async () => {};
  let workspace: Transaction["workspace"] | undefined;
  try {
    stopHeartbeat = heartbeat(backend, protocol, ticket);
    workspace = await createTaskWorkspace(workspaceDir, unit, { invocationId: ticket.attempt.invocation_id,
      snapshotId: context.snapshotId, inputSource: new AcceptedArtifactInputs(ticket.attempt.artifact_snapshot!, backend.revisions) });
    for (const change of receipt.changes) {
      const target = resolveWithin(workspace.root, change.path);
      if (change.blob === null) await fs.rm(target, { force: true });
      else {
        const bytes = await backend.revisions.read(change.blob);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, bytes);
      }
    }
    return { workspace, token: ticket.lease.token, invocationId: ticket.attempt.invocation_id,
      idempotencyKey: ticket.attempt.idempotency_key, stopHeartbeat, unit, accepted: { backend, protocol, ticket } };
  } catch (error) {
    // A failed projection does not turn accepted work into a failed strategy
    // or refund its provider reservation; the receipt remains recoverable.
    await stopHeartbeat();
    try { protocol.release(ticket); }
    finally { if (workspace) await destroyTaskWorkspace(workspace); }
    throw error;
  }
}
