import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { satisfies, closedGapFraction, evaluateContract, verificationKey } from "../src/lib/workflow/acceptance.js";

const coverage = { kind: "metric" as const, metric: "test_coverage", scope_key: "", operator: "at_least" as const,
                   target: 0.9, tolerance: 1e-6, direction: "maximize" as const };
const rows = { kind: "metric" as const, metric: "row_validity", scope_key: "", operator: "at_least" as const,
               target: 1, tolerance: 0, direction: "maximize" as const };
const exact = { kind: "metric" as const, metric: "artifacts", scope_key: "", operator: "equals" as const,
                target: 4, tolerance: 0, direction: "maximize" as const };
const improve = { metric: "test_coverage", scope_key: "", min_absolute_delta: 0.01,
                  min_gap_fraction: 0.2, max_attempts: 2 };

const snap = (entries: Record<string, number>) => new Map(Object.entries(entries));
function evaluate(before: Record<string, number>, after: Record<string, number>, extra = {}) {
  return evaluateContract({
    acceptance: [coverage], must_improve: [improve], must_preserve: [rows],
    before: snap(before), after: snap(after), attempts: 1, pending: [], unavailable: [], ...extra,
  });
}

describe("acceptance arithmetic", () => {
  it("satisfies within tolerance rather than by float identity", () => {
    expect(satisfies(coverage, 0.9 - 1e-9)).toBe(true);
    expect(satisfies(exact, 4)).toBe(true);
    expect(satisfies(exact, 5)).toBe(false);
  });

  it("measures equals progress as closed distance from above the target", () => {
    // Treating equals like at_least reports this as negative progress.
    expect(closedGapFraction(exact, 8, 6)).toBeCloseTo(0.5, 6);
  });

  it("measures equals progress as closed distance from below the target", () => {
    expect(closedGapFraction(exact, 0, 2)).toBeCloseTo(0.5, 6);
  });

  it("reports negative progress when an equals metric moves away", () => {
    expect(closedGapFraction(exact, 3, 1)).toBeLessThan(0);
  });

  it("accepts when the target is met and invariants hold", () => {
    expect(evaluate({ "test_coverage ": 0.5, "row_validity ": 1 },
                    { "test_coverage ": 0.95, "row_validity ": 1 })).toBe("accepted");
  });

  it("reports improved when both thresholds are met short of target", () => {
    expect(evaluate({ "test_coverage ": 0.5, "row_validity ": 1 },
                    { "test_coverage ": 0.65, "row_validity ": 1 })).toBe("improved");
  });

  it("rejects a slow crawl that clears the delta but not the gap fraction", () => {
    expect(evaluate({ "test_coverage ": 0.5, "row_validity ": 1 },
                    { "test_coverage ": 0.52, "row_validity ": 1 })).toBe("unmet");
  });

  it("blocks on a broken invariant even when the objective advanced", () => {
    expect(evaluate({ "test_coverage ": 0.5, "row_validity ": 1 },
                    { "test_coverage ": 0.95, "row_validity ": 0.8 }))
      .toBe("partially_improved_with_regression");
  });

  it("reports plain regression when nothing advanced", () => {
    expect(evaluate({ "test_coverage ": 0.5, "row_validity ": 1 },
                    { "test_coverage ": 0.5, "row_validity ": 0.8 })).toBe("regressed");
  });

  it("fails the measurement when a protected metric has no observation", () => {
    // A protected metric that cannot be measured has not been preserved; it is
    // unknown, and unknown must never read as a pass.
    expect(evaluate({ "test_coverage ": 0.5, "row_validity ": 1 }, { "test_coverage ": 0.95 }))
      .toBe("measurement_failed");
  });

  it("never accepts while a required measurement is pending", () => {
    expect(evaluate({ "test_coverage ": 0.5, "row_validity ": 1 },
                    { "test_coverage ": 0.99, "row_validity ": 1 },
                    { pending: ["test_coverage "] })).toBe("pending_verification");
  });

  it("reports measurement_failed when an acceptance metric is unavailable", () => {
    expect(evaluate({ "test_coverage ": 0.5, "row_validity ": 1 }, { "row_validity ": 1 },
                    { unavailable: ["test_coverage "] })).toBe("measurement_failed");
  });

  it("keeps two scopes of one metric independent", () => {
    const a = { ...coverage, scope_key: "module-a" };
    const b = { ...coverage, scope_key: "module-b" };
    const outcome = evaluateContract({
      acceptance: [a, b], must_improve: [], must_preserve: [],
      before: snap({ "test_coverage module-a": 0.5, "test_coverage module-b": 0.5 }),
      after: snap({ "test_coverage module-a": 0.95, "test_coverage module-b": 0.5 }),
      attempts: 1, pending: [], unavailable: [],
    });
    // One scope reaching target does not accept the other.
    expect(outcome).not.toBe("accepted");
  });

  it("is not_applicable for a unit with no objective", () => {
    expect(evaluateContract({
      acceptance: [], must_improve: [], must_preserve: [],
      before: snap({}), after: snap({}), attempts: 0, pending: [], unavailable: [],
    })).toBe("not_applicable");
  });

  it("reports strategy_exhausted once attempts are spent", () => {
    expect(evaluate({ "test_coverage ": 0.5, "row_validity ": 1 },
                    { "test_coverage ": 0.52, "row_validity ": 1 }, { attempts: 2 }))
      .toBe("strategy_exhausted");
  });

  it("matches every wire-contract conformance fixture", () => {
    const fixtures = JSON.parse(fs.readFileSync(
      path.join(process.cwd(), "fixtures/wire-contract/v1/arithmetic.json"), "utf-8")) as
      Array<{ name: string; criterion: typeof coverage; before: number; after: number; expect: string }>;
    expect(fixtures.length).toBeGreaterThan(8);
    for (const fixture of fixtures) {
      // Cases the SCHEMA must refuse are not arithmetic cases: there is no
      // outcome to compare because the criterion never compiles.
      // tests/contract-conformance.test.ts owns that half of the corpus.
      if (fixture.expect === "rejected") continue;
      const outcome = evaluateContract({
        acceptance: [fixture.criterion],
        must_improve: [{ metric: fixture.criterion.metric, scope_key: fixture.criterion.scope_key,
                         min_absolute_delta: 0, min_gap_fraction: 0, max_attempts: 9 }],
        must_preserve: [],
        before: snap({ [`${fixture.criterion.metric} ${fixture.criterion.scope_key}`]: fixture.before }),
        after: snap({ [`${fixture.criterion.metric} ${fixture.criterion.scope_key}`]: fixture.after }),
        attempts: 1, pending: [], unavailable: [],
      });
      expect(outcome, fixture.name).toBe(fixture.expect);
    }
  });
});

describe("verification criteria", () => {
  const verify = { kind: "verification" as const, verification_id: "figure_references",
                   scope_key: "", expect_pass: true };
  const id = verificationKey(verify);
  const base = {
    acceptance: [verify], must_improve: [], must_preserve: [],
    before: snap({}), after: snap({}), attempts: 1, pending: [], unavailable: [],
  };

  it("accepts a fresh pass bound to this attempt's request", () => {
    expect(evaluateContract({
      ...base,
      verifications: new Map([[id, { status: "passed" as const, request_id: "r1" }]]),
      verification_requests: new Map([[id, "r1"]]),
    })).toBe("accepted");
  });

  it("does not accept a result answering an earlier request", () => {
    // Same gate, same scope, previous attempt: it describes an earlier
    // workspace and says nothing about this one.
    expect(evaluateContract({
      ...base,
      verifications: new Map([[id, { status: "passed" as const, request_id: "r0" }]]),
      verification_requests: new Map([[id, "r1"]]),
    })).toBe("measurement_failed");
  });

  it("reports a failed verification as unmet, not as a missing measurement", () => {
    expect(evaluateContract({
      ...base,
      verifications: new Map([[id, { status: "failed" as const, request_id: "r1" }]]),
      verification_requests: new Map([[id, "r1"]]),
    })).toBe("unmet");
  });

  it("maps deferred to pending and unavailable to measurement_failed", () => {
    for (const [status, expected] of [["deferred", "pending_verification"], ["unavailable", "measurement_failed"]] as const) {
      expect(evaluateContract({
        ...base,
        verifications: new Map([[id, { status, request_id: "r1" }]]),
        verification_requests: new Map([[id, "r1"]]),
      }), status).toBe(expected);
    }
  });

  it("treats a criterion nobody requested as unknown", () => {
    expect(evaluateContract(base)).toBe("measurement_failed");
  });

  it("never lets a verification criterion reach the metric arithmetic", () => {
    // A metric objective alongside it still evaluates normally.
    expect(evaluateContract({
      ...base,
      acceptance: [coverage, verify],
      before: snap({ "test_coverage ": 0.5 }), after: snap({ "test_coverage ": 0.95 }),
      verifications: new Map([[id, { status: "passed" as const, request_id: "r1" }]]),
      verification_requests: new Map([[id, "r1"]]),
    })).toBe("accepted");
  });
});

describe("contract wellformedness", () => {
  it("refuses a must_improve policy with no acceptance criterion behind it", () => {
    // Reproduced: an unchanged 0.5 -> 0.5 returned accepted, because with no
    // metric acceptance criteria `every` is vacuously true.
    expect(() => evaluateContract({
      acceptance: [], must_preserve: [],
      must_improve: [{ metric: "m", scope_key: "", min_absolute_delta: 0.5, min_gap_fraction: 0.9, max_attempts: 3 }],
      before: snap({ "m ": 0.5 }), after: snap({ "m ": 0.5 }),
      attempts: 1, pending: [], unavailable: [],
    })).toThrow(/exactly one/i);
  });

  it("refuses a must_improve policy matching more than one criterion", () => {
    expect(() => evaluateContract({
      acceptance: [coverage, coverage], must_preserve: [], must_improve: [improve],
      before: snap({ "test_coverage ": 0.5 }), after: snap({ "test_coverage ": 0.5 }),
      attempts: 1, pending: [], unavailable: [],
    })).toThrow(/exactly one/i);
  });

  it("does not treat a missing baseline as zero", () => {
    // Assuming zero turns "never measured" into "improved from nothing".
    expect(evaluateContract({
      acceptance: [coverage], must_preserve: [], must_improve: [improve],
      before: snap({}), after: snap({ "test_coverage ": 0.4 }),
      attempts: 1, pending: [], unavailable: [],
    })).toBe("unmet");
  });
});
