import { describe, it, expect } from "vitest";
import { objectiveKey, strategyFingerprint, recordAttempt, isRepeatedStrategy } from "../src/lib/workflow/stagnation.js";

const base = { kind: "metric" as const, metric: "test_coverage", operator: "at_least" as const, target: 0.9,
               tolerance: 1e-6, direction: "maximize" as const };
const moduleA = { ...base, scope_key: "module-a" };
const moduleB = { ...base, scope_key: "module-b" };

describe("per-objective stagnation", () => {
  it("keys an objective by scope so one scope cannot reset another", () => {
    expect(objectiveKey(moduleA, ["f1"], ["src/a.ts"]))
      .not.toBe(objectiveKey(moduleB, ["f1"], ["src/b.ts"]));
  });

  it("keys an objective by target so a lowered bar is a different objective", () => {
    expect(objectiveKey(moduleA, [], [])).not.toBe(objectiveKey({ ...moduleA, target: 0.5 }, [], []));
  });

  it("counts consecutive unmet attempts per objective", () => {
    const key = objectiveKey(moduleA, [], []);
    const state = recordAttempt({}, key, "s1", "unmet", 0.5, 0.5).state;
    expect(recordAttempt(state, key, "s2", "unmet", 0.5, 0.5).progress.consecutive_unmet).toBe(2);
  });

  it("does not reset one objective when a different objective improves", () => {
    const a = objectiveKey(moduleA, [], []);
    const b = objectiveKey(moduleB, [], []);
    let state = recordAttempt({}, a, "s1", "unmet", 0.5, 0.5).state;
    state = recordAttempt(state, a, "s2", "unmet", 0.5, 0.5).state;
    state = recordAttempt(state, b, "s3", "accepted", 0.5, 0.95).state;
    expect(recordAttempt(state, a, "s4", "unmet", 0.5, 0.5).progress.consecutive_unmet).toBe(3);
  });

  it("resets the counter when the objective itself improves", () => {
    const key = objectiveKey(moduleA, [], []);
    const state = recordAttempt({}, key, "s1", "unmet", 0.5, 0.5).state;
    expect(recordAttempt(state, key, "s2", "improved", 0.5, 0.7).progress.consecutive_unmet).toBe(0);
  });

  it("rejects an identical fingerprint against an unchanged objective", () => {
    const key = objectiveKey(moduleA, [], []);
    const fingerprint = strategyFingerprint(key, "repair_module", "rewrite_tests");
    const { state } = recordAttempt({}, key, fingerprint, "unmet", 0.5, 0.5);
    expect(isRepeatedStrategy(state, key, fingerprint)).toBe(true);
  });

  it("allows a different effect against the same objective", () => {
    const key = objectiveKey(moduleA, [], []);
    const { state } = recordAttempt({}, key, strategyFingerprint(key, "repair_module", "rewrite_tests"), "unmet", 0.5, 0.5);
    expect(isRepeatedStrategy(state, key, strategyFingerprint(key, "repair_module", "add_cases"))).toBe(false);
  });

  it("allows a second attempt at a strategy that moved the objective", () => {
    const key = objectiveKey(moduleA, [], []);
    const fingerprint = strategyFingerprint(key, "repair_module", "rewrite_tests");
    const { state } = recordAttempt({}, key, fingerprint, "improved", 0.5, 0.7);
    // `improved` maps to `retry`. Rejecting the retry as a repeat would make
    // that action unreachable and end a run that was making progress.
    expect(isRepeatedStrategy(state, key, fingerprint)).toBe(false);
  });

  it("rejects the strategy once it stops moving the objective", () => {
    const key = objectiveKey(moduleA, [], []);
    const fingerprint = strategyFingerprint(key, "repair_module", "rewrite_tests");
    const first = recordAttempt({}, key, fingerprint, "improved", 0.5, 0.7);
    const second = recordAttempt(first.state, key, fingerprint, "unmet", 0.7, 0.7);
    expect(isRepeatedStrategy(second.state, key, fingerprint)).toBe(true);
  });

  it("does not count an infrastructure interruption as an attempted strategy", () => {
    const key = objectiveKey(moduleA, [], []);
    const fingerprint = strategyFingerprint(key, "repair_module", "rewrite_tests");
    const { state } = recordAttempt({}, key, fingerprint, "not_applicable", 0.5, 0.5);
    expect(isRepeatedStrategy(state, key, fingerprint)).toBe(false);
  });
});
