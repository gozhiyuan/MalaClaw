import { describe, it, expect } from "vitest";
import { WorkflowDef } from "../src/lib/schema.js";
import { computePin, pinDigest, assertPinMatches, PinMismatchError, RunPin } from "../src/lib/workflow/pinning.js";

const wf = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "a", owner: "x", outputs: ["a.md"] }] });
const env = {
  registry_versions: { metric: "1", finding: "1" },
  prompt_versions: { plan: "3" },
  model_profile: "flagship",
  evaluator_configuration: "1",
  tool_versions: { latex: "2024" },
};

describe("run pinning", () => {
  it("produces a stable digest for identical inputs", () => {
    expect(pinDigest(computePin(wf, env))).toBe(pinDigest(computePin(wf, env)));
  });

  it("changes the digest when any pinned dimension changes", () => {
    for (const drift of [
      { ...env, prompt_versions: { plan: "4" } },
      { ...env, model_profile: "economy" },
      { ...env, registry_versions: { metric: "2", finding: "1" } },
      { ...env, evaluator_configuration: "2" },
      { ...env, tool_versions: { latex: "2025" } },
    ]) {
      expect(pinDigest(computePin(wf, drift))).not.toBe(pinDigest(computePin(wf, env)));
    }
  });

  it("changes the digest when the workflow itself changes", () => {
    const other = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "a", owner: "x", outputs: ["b.md"] }] });
    expect(pinDigest(computePin(other, env))).not.toBe(pinDigest(computePin(wf, env)));
  });

  it("accepts a resume under the pinned definition", () => {
    expect(() => assertPinMatches(computePin(wf, env), computePin(wf, env))).not.toThrow();
  });

  it("fails a drifted resume and names what drifted", () => {
    const pin = computePin(wf, env);
    const drifted = computePin(wf, { ...env, prompt_versions: { plan: "9" } });
    try {
      assertPinMatches(pin, drifted);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(PinMismatchError);
      // Naming the field is what makes the pause actionable.
      expect((error as Error).message).toMatch(/prompt_versions/);
      expect((error as Error).message).toMatch(/migration/i);
    }
  });

  it("round-trips the full pin so drift diagnostics work after a restart", () => {
    // Storing only the digest tells an operator that something changed but
    // never what, which is not an actionable pause.
    const pin = computePin(wf, env);
    expect(RunPin.parse(JSON.parse(JSON.stringify(pin)))).toEqual(pin);
  });
});
