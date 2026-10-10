import path from "node:path";
import { ArtifactRevisions } from "./artifact-revisions.js";
import { ArtifactAcceptance } from "./artifact-acceptance.js";
import { TransactionalAttempts, type DispatchEffect } from "./transactional-attempts.js";
import { TransactionalApprovals } from "./transactional-approvals.js";
import { DurableBudgets, type BudgetAmounts } from "./durable-budgets.js";
import { TransactionalFlowPersistence, putFlowSnapshot } from "./transactional-flow-persistence.js";
import { withFlowPersistence } from "./flow-context.js";
import { assertAcceptedExecutionAuthority, type AcceptedExecutionBackend } from "./accepted-contract-cycle.js";
import { executionBuckets, executionStreams, type ExecutionStore } from "./execution-store.js";
import { FlowState, createInitialFlowState, flowDir } from "./state.js";
import { assertPinMatches, type RunPin } from "./pinning.js";
import type { WorkflowDef } from "../schema.js";

/** Composition root for the replacement backend, not another scheduler.
 * The caller owns the store lifetime. Public backend activation still requires
 * complete observation/checkpoint/projection integration and migration. */
export class TransactionalExecutionServices {
  readonly persistence: TransactionalFlowPersistence;
  readonly revisions: ArtifactRevisions;
  readonly attempts: TransactionalAttempts;
  readonly acceptance: ArtifactAcceptance;
  readonly approvals: TransactionalApprovals;
  readonly budgets: DurableBudgets;

  constructor(readonly workspaceDir: string, private readonly store: ExecutionStore,
    private readonly now: () => number = Date.now) {
    this.persistence = new TransactionalFlowPersistence(store, now);
    this.revisions = new ArtifactRevisions(path.join(flowDir(workspaceDir), "objects"));
    this.attempts = new TransactionalAttempts(store);
    this.acceptance = new ArtifactAcceptance(store, this.revisions, now);
    this.approvals = new TransactionalApprovals(store, this.revisions, workspaceDir, now);
    this.budgets = new DurableBudgets(store);
  }

  scope<T>(body: () => T | Promise<T>): Promise<T> {
    return withFlowPersistence(this.workspaceDir, this.persistence, body);
  }

  taskBackend(effect: DispatchEffect, budgetAmounts?: BudgetAmounts): AcceptedExecutionBackend {
    return { store: this.store, revisions: this.revisions, effect,
      ...(budgetAmounts === undefined ? {} : { budgetAmounts }) };
  }

  /** Explicit first initialization, or an identity-checked read on replay.
   * Never reset, repin, or attach an orphan execution history to a new run. */
  async initialize(workflow: WorkflowDef, pin: RunPin): Promise<FlowState> {
    return this.scope(async () => {
      await assertAcceptedExecutionAuthority(this.workspaceDir, this.store);
      const at = new Date(this.now()).toISOString();
      const initial = createInitialFlowState(workflow, pin, at);
      return this.store.transaction(tx => {
        const record = tx.get("runs", "flow");
        if (record.value !== null) {
          const current = FlowState.parse(record.value);
          if (current.generation !== record.revision) throw new Error("Corrupt run generation; explicit recovery required");
          if (!current.runPin || current.workflowHash !== initial.workflowHash || current.irVersion !== initial.irVersion
            || current.pinDigest !== initial.pinDigest) throw new Error("Run identity changed; explicit validated migration required");
          assertPinMatches(current.runPin, pin);
          return current;
        }
        if (record.revision !== 0) throw new Error("Run state was removed; explicit recovery required");
        // Accepted input imports may precede initialization. Everything else
        // must start with this run, including controls, reservations and events.
        for (const bucket of executionBuckets) {
          if (bucket !== "artifact_refs" && tx.list(bucket).length > 0)
            throw new Error(`Orphan ${bucket} history; explicit recovery required`);
        }
        for (const stream of executionStreams) {
          if (tx.read(stream, "run").length > 0) throw new Error(`Orphan ${stream} history; explicit recovery required`);
        }
        putFlowSnapshot(tx, initial, [{ type: "flow_initialized", at }], at);
        return initial;
      });
    });
  }
}
