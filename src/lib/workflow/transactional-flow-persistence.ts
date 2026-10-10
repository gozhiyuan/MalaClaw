import crypto from "node:crypto";
import { FlowState, FlowControl, StaleFlowStateError, type FlowEvent } from "./state.js";
import type { ExecutionStore, ExecutionTransaction } from "./execution-store.js";
import { assertAcceptedApprovalsCurrent } from "./accepted-approval-record.js";
import type { FlowPersistence } from "./flow-persistence.js";

/** Internal qualification component sharing the SAME store as attempts,
 * receipts and budgets. Never select independently for an existing run. */
export class TransactionalFlowPersistence implements FlowPersistence {
  readonly atomicStateEvents = true;
  constructor(private readonly store: ExecutionStore, private readonly now: () => number = Date.now) {}

  /** Authority identity only; callers cannot replace or mutate the binding. */
  usesExecutionStore(store: ExecutionStore): boolean { return this.store === store; }

  async load(): Promise<FlowState | null> {
    return this.store.transaction(tx => {
      const record = tx.get("runs", "flow");
      if (record.value === null) {
        if (record.revision !== 0) throw new Error("Run state was removed; explicit recovery required");
        return null;
      }
      const state = FlowState.parse(record.value);
      if (state.generation !== record.revision) throw new Error("Run state generation does not match store revision");
      return state;
    });
  }

  async save(state: FlowState, events: readonly FlowEvent[] = []): Promise<void> {
    // Copy and validate before the transaction. Mutate the caller only AFTER
    // durable commit, so failure cannot advance its in-memory generation.
    const next = FlowState.parse(structuredClone(state));
    const recorded = events.map(event => this.recorded(event));
    const at = new Date(this.now()).toISOString();
    const generation = this.store.transaction(tx => {
      putFlowSnapshot(tx, next, recorded, at);
      return next.generation;
    });
    state.generation = generation;
    state.updatedAt = at;
  }

  async append(event: FlowEvent): Promise<void> {
    const recorded = this.recorded(event);
    this.store.transaction(tx => { tx.append("events", "run", recorded); });
  }
  async events(): Promise<FlowEvent[]> {
    return this.store.transaction(tx => tx.read<FlowEvent>("events", "run").map(event => event.value));
  }
  async control(): Promise<FlowControl | null> {
    return this.store.transaction(tx => {
      const value = tx.get("controls", "operator").value;
      return value === null ? null : FlowControl.parse(value);
    });
  }
  async request(action: FlowControl["action"]): Promise<FlowControl> {
    const control = FlowControl.parse({ action, requestedAt: new Date(this.now()).toISOString(), requestId: crypto.randomUUID() });
    this.store.transaction(tx => {
      const current = tx.get("controls", "operator");
      tx.put("controls", "operator", current.revision, control);
      tx.append("events", "run", this.recorded({ type: `operator_${action}_requested` }));
    });
    return control;
  }
  async clear(expected?: FlowControl | null): Promise<void> {
    this.store.transaction(tx => {
      const record = tx.get("controls", "operator");
      const current = record.value === null ? null : FlowControl.parse(record.value);
      if (expected !== undefined && JSON.stringify(current) !== JSON.stringify(expected))
        throw new Error("Operator control changed before acknowledgement");
      if (current !== null) tx.put("controls", "operator", record.revision, null);
    });
  }
  private recorded(event: FlowEvent): FlowEvent {
    if (typeof event.type !== "string" || !event.type) throw new Error("Event type must be a nonempty string");
    return structuredClone({ ...event, ts: event.ts ?? new Date(this.now()).toISOString() });
  }
}

/** Shared synchronous commit boundary for scheduler and operator changes. */
export function putFlowSnapshot(tx: ExecutionTransaction, next: FlowState, events: readonly FlowEvent[], at: string): void {
  const current = tx.get("runs", "flow");
  if (current.revision !== next.generation) throw new StaleFlowStateError(current.revision, next.generation);
  if (current.value === null && current.revision > 0) throw new Error("Cannot silently recreate removed run state");
  if (current.value !== null) {
    const previous = FlowState.parse(current.value);
    if (previous.generation !== current.revision) throw new Error("Corrupt run generation; refusing overwrite");
    if (previous.workflowHash !== next.workflowHash || previous.irVersion !== next.irVersion
      || previous.pinDigest !== next.pinDigest || JSON.stringify(previous.runPin) !== JSON.stringify(next.runPin))
      throw new Error("Run identity changed; explicit validated migration required");
  }
  assertAcceptedApprovalsCurrent(tx, next);
  next.generation = current.revision + 1;
  next.updatedAt = at;
  tx.put("runs", "flow", current.revision, next);
  for (const event of events) tx.append("events", "run", event);
}
