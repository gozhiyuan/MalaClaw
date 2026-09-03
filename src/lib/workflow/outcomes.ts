import { z } from "zod";

/** Did the unit run? Independent of whether its contract was satisfied.
 *
 * Recall, builds, packaging and measurement units all need an execution result
 * and have no quality objective at all; collapsing both axes into one enum is
 * how "the stage succeeded but the gate is still failing" became invisible. */
export const ExecutionOutcome = z.enum([
  "completed", "failed", "timeout", "quota_exhausted", "cancelled",
]);
export type ExecutionOutcome = z.infer<typeof ExecutionOutcome>;

export const ContractOutcome = z.enum([
  "not_applicable", "accepted", "improved", "pending_verification",
  "unmet", "stalled", "regressed", "partially_improved_with_regression",
  "strategy_exhausted", "unreachable", "operator_required",
  "repeated_strategy", "undeclared_write", "undeclared_read",
  "measurement_failed", "requires_reconciliation",
]);
export type ContractOutcome = z.infer<typeof ContractOutcome>;

export type ExecutionAction =
  | "evaluate_contract" | "retry_unit" | "reconcile_then_retry"
  | "pause_and_resume_from_checkpoint" | "pause";

export type ContractAction =
  | "continue" | "retry" | "defer_to_round" | "diagnose" | "change_strategy"
  | "pause" | "block" | "reject" | "retry_measurement_then_block";

export const EXECUTION_POLICY: Record<ExecutionOutcome, ExecutionAction> = {
  completed: "evaluate_contract",
  failed: "retry_unit",
  // Lease expiry, never elapsed time. See leases.ts.
  timeout: "reconcile_then_retry",
  // An infrastructure interruption, not a failed repair strategy: it must never
  // consume a strategy attempt or advance a stagnation counter.
  quota_exhausted: "pause_and_resume_from_checkpoint",
  cancelled: "pause",
};

export const CONTRACT_POLICY: Record<ContractOutcome, ContractAction> = {
  not_applicable: "continue",
  accepted: "continue",
  improved: "retry",
  pending_verification: "defer_to_round",
  unmet: "diagnose",
  stalled: "change_strategy",
  regressed: "block",
  partially_improved_with_regression: "block",
  strategy_exhausted: "pause",
  unreachable: "pause",
  operator_required: "block",
  repeated_strategy: "reject",
  undeclared_write: "block",
  undeclared_read: "block",
  measurement_failed: "retry_measurement_then_block",
  requires_reconciliation: "block",
};

export function executionAction(outcome: ExecutionOutcome): ExecutionAction {
  return EXECUTION_POLICY[outcome];
}
export function contractAction(outcome: ContractOutcome): ContractAction {
  return CONTRACT_POLICY[outcome];
}

/** `pause` halts the run; `block` additionally marks the workspace so no
 * downstream unit may run until the block is cleared. */
export function blocksWorkspace(outcome: ContractOutcome): boolean {
  return CONTRACT_POLICY[outcome] === "block";
}
