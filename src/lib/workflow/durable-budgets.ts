import { z } from "zod";
import { canonicalJson } from "./canonical.js";
import type { ExecutionStore, ExecutionTransaction } from "./execution-store.js";

const resources = ["model_tokens", "model_calls", "renders", "fulltext_fetches", "active_ms"] as const;
export type BudgetResource = typeof resources[number];
const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const Vector = z.record(z.enum(resources), amount).refine(v => Object.keys(v).length > 0, "Empty reservation");
const Usage = z.record(z.enum(resources), amount.nullable());
const Account = z.object({ limit: amount, held: amount, spent: amount }).strict();
export const BudgetReservation = z.object({
  invocation_id: z.string().min(1), amounts: Vector,
  reported: Usage.default({}),
  status: z.enum(["reserved", "dispatched", "uncertain", "settled", "void"]),
}).strict();
export type BudgetReservation = z.infer<typeof BudgetReservation>;
export type BudgetAmounts = Partial<Record<BudgetResource, number>>;
export type BudgetUsage = Partial<Record<BudgetResource, number | null>>;

const accountKey = (resource: BudgetResource) => `budget:${resource}`;
function sum(left: number, right: number): number { return amount.parse(left + right); }
function event(tx: ExecutionTransaction, type: string, reservation: BudgetReservation): void {
  tx.append("events", "run", { type, invocation_id: reservation.invocation_id,
    resources: Object.keys(reservation.amounts) });
}

/** Called inside the same transaction as dispatch intent. Reservation is not
 * proof that the provider processed a request; uncertainty must retain holds. */
export function markBudgetDispatched(tx: ExecutionTransaction, invocationId: string, model: boolean): void {
  const record = tx.get("budget_reservations", invocationId);
  if (record.value === null) {
    if (model) throw new Error("Model dispatch requires a durable token and call reservation");
    return;
  }
  const reservation = BudgetReservation.parse(record.value);
  if (reservation.invocation_id !== invocationId || reservation.status !== "reserved")
    throw new Error("Dispatch budget reservation is not available");
  if (model && (!(reservation.amounts.model_tokens! > 0) || reservation.amounts.model_calls !== 1))
    throw new Error("Model dispatch requires positive token capacity and one model call");
  tx.put("budget_reservations", invocationId, record.revision, { ...reservation, status: "dispatched" });
  event(tx, "budget_dispatched", reservation);
}

/** Authoritative counters and per-invocation holds. No application artifact
 * bodies or provider credentials belong in this ledger. */
export class DurableBudgets {
  constructor(private readonly store: ExecutionStore) {}

  setLimit(resource: BudgetResource, expectedRevision: number, limit: number): number {
    z.enum(resources).parse(resource); amount.parse(limit);
    return this.store.transaction(tx => {
      const current = tx.get("controls", accountKey(resource));
      const account = current.value === null ? { limit, held: 0, spent: 0 } : Account.parse(current.value);
      if (limit < sum(account.held, account.spent)) throw new Error("Budget limit is below committed spending and outstanding reservations");
      return tx.put("controls", accountKey(resource), expectedRevision, { ...account, limit });
    });
  }

  reserve(invocationId: string, input: BudgetAmounts): BudgetReservation {
    const amounts = Vector.parse(input);
    return this.store.transaction(tx => {
      const current = tx.get("budget_reservations", invocationId);
      if (current.value !== null) {
        const existing = BudgetReservation.parse(current.value);
        if (existing.invocation_id !== invocationId || canonicalJson(existing.amounts) !== canonicalJson(amounts))
          throw new Error("Budget reservation identity cannot be rebound");
        return existing;
      }
      const attempt = z.object({ invocation_id: z.literal(invocationId), status: z.literal("prepared") })
        .passthrough().parse(tx.get("attempts", invocationId).value);
      const reservation = BudgetReservation.parse({ invocation_id: attempt.invocation_id, amounts, status: "reserved" });
      for (const [resource, value] of Object.entries(amounts) as [BudgetResource, number][]) {
        const record = tx.get("controls", accountKey(resource));
        const account = Account.parse(record.value);
        const held = sum(account.held, value);
        if (sum(held, account.spent) > account.limit) throw new Error(`Budget exhausted: ${resource}; adjust the plan or ceiling before dispatch`);
        tx.put("controls", accountKey(resource), record.revision, { ...account, held });
      }
      tx.put("budget_reservations", invocationId, current.revision, reservation);
      event(tx, "budget_reserved", reservation);
      return reservation;
    });
  }

  /** Explicit null means unknown, not zero. Partial reports must enumerate all
   * reserved resources, using null for those not yet known. A later report may
   * resolve nulls, but may not alter usage already accepted. */
  report(invocationId: string, input: BudgetUsage): BudgetReservation {
    const usage = Usage.parse(input);
    return this.store.transaction(tx => {
      const current = tx.get("budget_reservations", invocationId);
      const reservation = BudgetReservation.parse(current.value);
      if (reservation.invocation_id !== invocationId || reservation.status === "reserved" || reservation.status === "void")
        throw new Error("Usage requires a dispatched reservation");
      if (Object.keys(usage).sort().join(",") !== Object.keys(reservation.amounts).sort().join(","))
        throw new Error("Usage must explicitly report every reserved resource; unknown is null");
      const reported = { ...reservation.reported };
      for (const [resource, actual] of Object.entries(usage) as [BudgetResource, number | null][]) {
        const previous = reported[resource];
        if (typeof previous === "number") {
          if (actual !== null && actual !== previous) throw new Error("Accepted usage cannot be overwritten; operator audit required");
          continue;
        }
        reported[resource] = actual;
        if (actual === null) continue;
        const accountRecord = tx.get("controls", accountKey(resource));
        const account = Account.parse(accountRecord.value);
        const held = amount.parse(account.held - reservation.amounts[resource]!);
        const spent = sum(account.spent, actual);
        // Actual overruns are recorded truthfully, not clamped to a ceiling.
        // They leave no capacity for subsequent reservations.
        tx.put("controls", accountKey(resource), accountRecord.revision, { ...account, held, spent });
        if (sum(held, spent) > account.limit) tx.append("events", "run", { type: "budget_overrun", invocation_id: invocationId, resource });
      }
      const status = Object.values(reported).every(value => typeof value === "number") ? "settled" : "uncertain";
      const updated = BudgetReservation.parse({ ...reservation, reported, status });
      if (canonicalJson(updated) !== canonicalJson(reservation)) {
        tx.put("budget_reservations", invocationId, current.revision, updated);
        event(tx, status === "settled" ? "budget_settled" : "budget_usage_uncertain", updated);
      }
      return updated;
    });
  }

  voidBeforeDispatch(invocationId: string): void {
    this.store.transaction(tx => {
      const current = tx.get("budget_reservations", invocationId);
      const reservation = BudgetReservation.parse(current.value);
      if (reservation.invocation_id !== invocationId) throw new Error("Budget reservation identity mismatch");
      if (reservation.status === "void") return;
      if (reservation.status !== "reserved" || tx.get("dispatch_intents", invocationId).value !== null)
        throw new Error("Cannot release a dispatched or uncertain reservation without usage reconciliation");
      for (const [resource, value] of Object.entries(reservation.amounts) as [BudgetResource, number][]) {
        const record = tx.get("controls", accountKey(resource));
        const account = Account.parse(record.value);
        tx.put("controls", accountKey(resource), record.revision, { ...account, held: amount.parse(account.held - value) });
      }
      tx.put("budget_reservations", invocationId, current.revision, { ...reservation, status: "void" });
      event(tx, "budget_voided_before_dispatch", reservation);
    });
  }

  remaining(resource: BudgetResource): number {
    z.enum(resources).parse(resource);
    return this.store.transaction(tx => {
      const account = Account.parse(tx.get("controls", accountKey(resource)).value);
      return Math.max(0, account.limit - sum(account.held, account.spent));
    });
  }
}
