import { describe, it, expect } from "vitest";
import { WorkflowDef, matchesEnvelope } from "../src/lib/schema.js";

const v2 = (stages: unknown[]) => WorkflowDef.parse({ ir_version: 2, stages });

describe("IR v2 effect declarations", () => {
  it("requires ir_version explicitly rather than defaulting", () => {
    // An unversioned manifest is v1; silently reading it as v2 would defeat the
    // explicit rejection in Task 3.
    expect(() => WorkflowDef.parse({ stages: [{ id: "a", owner: "x" }] })).toThrow();
    expect(v2([{ id: "a", owner: "x" }]).ir_version).toBe(2);
  });

  it("accepts a mutation unit declaring reads, writes and an envelope", () => {
    const wf = v2([{
      id: "repair", owner: "eng", kind: "mutation",
      reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"],
      outputs: ["src/a.ts"], evaluate_with: ["measure"],
    }]);
    const stage = wf.stages[0] as { kind: string; writes: string[]; owns: string[] };
    expect(stage.kind).toBe("mutation");
    expect(stage.writes).toEqual(["src/a.ts"]);
    expect(stage.owns).toEqual(["src/**"]);
  });

  it("accepts a measurement unit declaring the observations it writes", () => {
    const wf = v2([{
      id: "measure", owner: "ci", kind: "measurement",
      reads: ["src/**"], writes_observations: ["test_coverage"],
      outputs: ["reports/measurements.json"],
    }]);
    expect((wf.stages[0] as { writes_observations: string[] }).writes_observations)
      .toEqual(["test_coverage"]);
  });

  it("rejects a mutation unit that writes observations grading itself", () => {
    expect(() => v2([{
      id: "repair", owner: "eng", kind: "mutation",
      writes: ["src/a.ts"], owns: ["src/**"], writes_observations: ["test_coverage"],
    }])).toThrow(/mutation unit may not write observations/i);
  });

  it("rejects a measurement unit that mutates files", () => {
    expect(() => v2([{
      id: "measure", owner: "ci", kind: "measurement",
      writes: ["src/a.ts"], owns: ["src/**"], writes_observations: ["test_coverage"],
    }])).toThrow(/measurement unit may not declare/i);
  });

  it("requires writes and outputs to fall inside the envelope", () => {
    expect(() => v2([{
      id: "repair", owner: "eng", kind: "mutation",
      writes: ["docs/a.md"], owns: ["src/**"], outputs: ["docs/a.md"],
    }])).toThrow(/outside its owns envelope/i);
  });

  it("carries scoped criteria with tolerance and direction compiled in", () => {
    const wf = v2([{
      id: "repair", owner: "eng", kind: "mutation", owns: ["src/**"], writes: ["src/a.ts"],
      outputs: ["src/a.ts"],
      acceptance: [{ kind: "metric", metric: "test_coverage", scope_key: "module-a", operator: "at_least",
                     target: 0.9, tolerance: 0.000001, direction: "maximize" }],
      must_preserve: [{ kind: "metric", metric: "row_validity", scope_key: "", operator: "at_least",
                        target: 1, tolerance: 0, direction: "maximize" }],
      // Required alongside must_preserve: a unit that can break an invariant
      // must say who may put it back.
      corrective_capability: "restore_rows",
    }]);
    const stage = wf.stages[0] as { acceptance: Array<{ scope_key: string; tolerance: number }> };
    expect(stage.acceptance[0].scope_key).toBe("module-a");
    expect(stage.acceptance[0].tolerance).toBeCloseTo(1e-6, 12);
  });

  it("rejects an operator that fights the compiled direction", () => {
    expect(() => v2([{
      id: "repair", owner: "eng", kind: "mutation", owns: ["src/**"],
      acceptance: [{ kind: "metric", metric: "defects", scope_key: "", operator: "at_least",
                     target: 1, tolerance: 0, direction: "minimize" }],
    }])).toThrow(/direction/i);
  });

  it("rejects a criterion that omits its discriminator", () => {
    // A discriminated union reads `kind` before applying any member default, so
    // an omitted discriminator matches no arm at all.
    expect(() => v2([{
      id: "repair", owner: "eng", kind: "mutation", owns: ["src/**"],
      acceptance: [{ metric: "test_coverage", scope_key: "", operator: "at_least",
                     target: 0.9, tolerance: 0, direction: "maximize" }],
    }])).toThrow();
  });

  it("accepts a verification criterion, which carries no digest at all", () => {
    // It is compiled before the repair runs, so the bytes it must be checked
    // against do not exist yet; freshness binds at request time.
    const wf = v2([{
      id: "repair", owner: "eng", kind: "mutation", owns: ["src/**"], writes: ["src/a.ts"],
      outputs: ["src/a.ts"],
      acceptance: [{ kind: "verification", verification_id: "figure_references", scope_key: "" }],
    }]);
    const stage = wf.stages[0] as { acceptance: Array<Record<string, unknown>> };
    expect(stage.acceptance[0].expect_pass).toBe(true);
    expect(stage.acceptance[0]).not.toHaveProperty("input_digest");
  });

  it("keeps must_preserve metric-only", () => {
    expect(() => v2([{
      id: "repair", owner: "eng", kind: "mutation", owns: ["src/**"],
      corrective_capability: "restore_rows",
      must_preserve: [{ kind: "verification", verification_id: "x", scope_key: "" }],
    }])).toThrow();
  });

  it("requires a corrective capability wherever an invariant is protected", () => {
    expect(() => v2([{
      id: "repair", owner: "eng", kind: "mutation", owns: ["src/**"],
      must_preserve: [{ kind: "metric", metric: "row_validity", scope_key: "", operator: "at_least",
                        target: 1, tolerance: 0, direction: "maximize" }],
    }])).toThrow(/corrective_capability/);
  });

  it("declares the observation store rather than hardcoding one", () => {
    expect(v2([{ id: "a", owner: "x" }]).observation_store).toBe(".malaclaw/observations");
  });

  it("matches envelopes by exact path or trailing glob only", () => {
    expect(matchesEnvelope("src/**", "src/a/b.ts")).toBe(true);
    expect(matchesEnvelope("src/a.ts", "src/a.ts")).toBe(true);
    expect(matchesEnvelope("src/a.ts", "src/b.ts")).toBe(false);
  });
});
