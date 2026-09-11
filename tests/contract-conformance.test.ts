import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { MeasurementEnvelope } from "../src/lib/workflow/measurements.js";
import { evaluateContract } from "../src/lib/workflow/acceptance.js";
import { Criterion } from "../src/lib/schema.js";
import { wireContractFixtureDir } from "../src/sdk/index.js";

type ArithmeticCase = {
  name: string; criterion: unknown; before: number; after: number; expect: string; reason?: string;
};
type EnvelopeCase = { name: string; envelope: unknown; expect: "accepted" | "rejected"; reason?: string };

const dir = wireContractFixtureDir();
const arithmetic: ArithmeticCase[] = JSON.parse(fs.readFileSync(path.join(dir, "arithmetic.json"), "utf-8"));
const envelopes: EnvelopeCase[] = JSON.parse(fs.readFileSync(path.join(dir, "envelope.json"), "utf-8"));

describe("wire contract conformance", () => {
  it("ships both fixture families", () => {
    expect(arithmetic.length).toBeGreaterThan(9);
    expect(envelopes.length).toBeGreaterThan(6);
  });

  it("matches every arithmetic case", () => {
    for (const fixture of arithmetic) {
      const parsed = Criterion.safeParse(fixture.criterion);
      if (fixture.expect === "rejected") {
        expect(parsed.success, fixture.name).toBe(false);
        continue;
      }
      expect(parsed.success, fixture.name).toBe(true);
      const criterion = parsed.data!;
      if (criterion.kind !== "metric") continue;
      const key = `${criterion.metric} ${criterion.scope_key}`;
      expect(evaluateContract({
        acceptance: [criterion],
        must_improve: [{ metric: criterion.metric, scope_key: criterion.scope_key,
                         min_absolute_delta: 0, min_gap_fraction: 0, max_attempts: 9 }],
        must_preserve: [],
        before: new Map([[key, fixture.before]]),
        after: new Map([[key, fixture.after]]),
        attempts: 1, pending: [], unavailable: [],
      }), fixture.name).toBe(fixture.expect);
    }
  });

  it("accepts or rejects every envelope case as specified", () => {
    for (const fixture of envelopes) {
      const parsed = MeasurementEnvelope.safeParse(fixture.envelope);
      expect(parsed.success, `${fixture.name} (${fixture.reason ?? ""})`)
        .toBe(fixture.expect === "accepted");
    }
  });

  it("covers equals from above, below and at target", () => {
    const names = arithmetic.map((fixture) => fixture.name).join(" ");
    expect(names).toMatch(/equals starting above/);
    expect(names).toMatch(/equals starting below/);
    expect(names).toMatch(/equals reaches target/);
  });

  it("covers operator/direction rejection in both directions", () => {
    const rejected = arithmetic.filter((fixture) => fixture.expect === "rejected");
    expect(rejected.length).toBeGreaterThanOrEqual(2);
  });

  it("resolves the shipped fixture directory from the package, not the source tree", () => {
    // MrMaLiang reads this same path through its pinned runtime; a source-tree
    // path would resolve to nothing once installed.
    expect(fs.existsSync(path.join(dir, "arithmetic.json"))).toBe(true);
  });
});
