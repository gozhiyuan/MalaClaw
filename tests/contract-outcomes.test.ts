import { describe, it, expect } from "vitest";
import {
  ContractOutcome, ExecutionOutcome, CONTRACT_POLICY, EXECUTION_POLICY,
  contractAction, executionAction, blocksWorkspace,
} from "../src/lib/workflow/outcomes.js";

describe("two-axis outcomes", () => {
  it("separates execution success from contract success", () => {
    expect(executionAction("completed")).toBe("evaluate_contract");
    expect(contractAction("unmet")).toBe("diagnose");
  });

  it("gives every outcome on both axes exactly one policy", () => {
    for (const outcome of ContractOutcome.options) expect(CONTRACT_POLICY[outcome]).toBeDefined();
    for (const outcome of ExecutionOutcome.options) expect(EXECUTION_POLICY[outcome]).toBeDefined();
  });

  it("treats a unit with no quality objective as not_applicable", () => {
    expect(contractAction("not_applicable")).toBe("continue");
  });

  it("resumes a quota interruption instead of counting it as a failed strategy", () => {
    expect(executionAction("quota_exhausted")).toBe("pause_and_resume_from_checkpoint");
  });

  it("blocks for regressions, effect violations and unreconciled effects", () => {
    for (const outcome of ["regressed", "partially_improved_with_regression",
      "undeclared_write", "undeclared_read", "requires_reconciliation"] as const) {
      expect(blocksWorkspace(outcome), outcome).toBe(true);
    }
  });

  it("does not block for a merely unmet objective", () => {
    expect(blocksWorkspace("unmet")).toBe(false);
    expect(blocksWorkspace("improved")).toBe(false);
  });

  it("retries a failed measurement before blocking", () => {
    expect(contractAction("measurement_failed")).toBe("retry_measurement_then_block");
  });

  it("distinguishes exhausted strategies from proven unreachability", () => {
    expect(contractAction("strategy_exhausted")).toBe("pause");
    expect(contractAction("unreachable")).toBe("pause");
  });
});
