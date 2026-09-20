import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { ingestEnvelope } from "../src/lib/workflow/measurements.js";
import { currentObservation } from "../src/lib/workflow/observations.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
const STORE = ".malaclaw/observations";
const unit = { unitKey: "measure", writes_observations: ["test_coverage", "row_validity"] };

async function withEnvelope(measurements: unknown[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-ingest-"));
  dirs.push(dir);
  await fs.mkdir(path.join(dir, "reports"), { recursive: true });
  await fs.writeFile(path.join(dir, "reports/measurements.json"), JSON.stringify({
    version: 1, as_of_date: "2026-09-01T00:00:00.000Z", measurements,
  }), "utf-8");
  return dir;
}
const measured = (overrides: Record<string, unknown> = {}) => ({
  metric: "test_coverage", scope_key: "", status: "measured", value: 0.62,
  target: 0.9, operator: "at_least", tolerance: 0.000001, direction: "maximize",
  evaluator: "coverage", evaluator_digest: "a".repeat(64), input_digest: "b".repeat(64),
  measurement_kind: "script", ...overrides,
});

describe("measurement ingestion", () => {
  it("appends a measured entry with an engine-allocated sequence", async () => {
    const dir = await withEnvelope([measured()]);
    const result = await ingestEnvelope(dir, STORE, "reports/measurements.json", unit);
    expect(result.appended).toHaveLength(1);
    expect(result.appended[0].sequence).toBeGreaterThan(0);
    expect((await currentObservation(dir, STORE, "test_coverage", "", "b".repeat(64), "a".repeat(64)))?.value)
      .toBeCloseTo(0.62, 6);
  });

  it("distinguishes unavailable from deferred", async () => {
    const dir = await withEnvelope([
      { ...measured(), status: "unavailable", value: undefined, reason: "corpus missing" },
      { ...measured(), metric: "row_validity", status: "deferred", value: undefined },
    ]);
    const result = await ingestEnvelope(dir, STORE, "reports/measurements.json", unit);
    // Scope travels with the identity: a per-scope deferral is not a deferral
    // of the whole objective.
    expect(result.unavailable).toEqual([
      { metric: "test_coverage", scope_key: "", reason: "corpus missing" }]);
    expect(result.deferred).toEqual([{ metric: "row_validity", scope_key: "" }]);
    expect(result.outcome).toBe("measurement_failed");
  });

  it("returns pending_verification when only deferrals remain", async () => {
    const dir = await withEnvelope([{ ...measured(), status: "deferred", value: undefined }]);
    expect((await ingestEnvelope(dir, STORE, "reports/measurements.json", unit)).outcome)
      .toBe("pending_verification");
  });

  it("rejects a model entry with no judgment", async () => {
    const dir = await withEnvelope([{ ...measured(), measurement_kind: "model" }]);
    await expect(ingestEnvelope(dir, STORE, "reports/measurements.json", unit))
      .rejects.toThrow(/judgment/i);
  });

  it("rejects a script entry that carries a judgment", async () => {
    const dir = await withEnvelope([{
      ...measured(),
      judgment: { reasons: [], confidence: 0.5, rubric_version: "1", evidence_refs: [], adjudicated: false, disagreement: "none" },
    }]);
    await expect(ingestEnvelope(dir, STORE, "reports/measurements.json", unit))
      .rejects.toThrow(/judgment/i);
  });

  it("rejects a metric the unit did not declare", async () => {
    const dir = await withEnvelope([{ ...measured(), metric: "smuggled" }]);
    await expect(ingestEnvelope(dir, STORE, "reports/measurements.json", unit))
      .rejects.toThrow(/did not declare/i);
  });

  it("permits only byte-identical undeclared entries carried from the task baseline", async () => {
    const carried = { ...measured({ metric: "prior_metric", value: 0.4 }) };
    const current = measured();
    const dir = await withEnvelope([carried, current]);
    const baseline = new Map([["prior_metric ", crypto.createHash("sha256").update(JSON.stringify(carried)).digest("hex")]]);
    const result = await ingestEnvelope(dir, STORE, "reports/measurements.json", unit, baseline);
    expect(result.appended.map((entry) => entry.metric)).toEqual(["test_coverage"]);

    const altered = { ...carried, value: 0.9 };
    const alteredDir = await withEnvelope([altered, current]);
    await expect(ingestEnvelope(alteredDir, STORE, "reports/measurements.json", unit, baseline))
      .rejects.toThrow(/did not declare/i);
  });

  it("rejects an unrecognized envelope version", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-ingest-v-"));
    dirs.push(dir);
    await fs.mkdir(path.join(dir, "reports"), { recursive: true });
    await fs.writeFile(path.join(dir, "reports/measurements.json"),
      JSON.stringify({ version: 2, measurements: [] }), "utf-8");
    await expect(ingestEnvelope(dir, STORE, "reports/measurements.json", unit))
      .rejects.toThrow(/version|literal/i);
  });

  it("ingests one entry per scope for a scoped metric", async () => {
    const dir = await withEnvelope([
      measured({ metric: "test_coverage", scope_key: "module-a", value: 0.5 }),
      measured({ metric: "test_coverage", scope_key: "module-b", value: 0.8 }),
    ]);
    const result = await ingestEnvelope(dir, STORE, "reports/measurements.json", unit);
    expect(result.appended.map((o) => o.scope_key).sort()).toEqual(["module-a", "module-b"]);
  });
});

describe("envelope validation happens before any append", () => {
  it("rejects an unavailable entry with no reason", async () => {
    const dir = await withEnvelope([{ ...measured(), status: "unavailable", value: undefined }]);
    await expect(ingestEnvelope(dir, STORE, "reports/measurements.json", unit)).rejects.toThrow(/state why/i);
  });

  it("rejects a value on an entry that was not measured", async () => {
    // A number nobody took would enter the store as an invented observation.
    const dir = await withEnvelope([{ ...measured(), status: "deferred" }]);
    await expect(ingestEnvelope(dir, STORE, "reports/measurements.json", unit))
      .rejects.toThrow(/only a measured entry/i);
  });

  it("rejects the same metric and scope reported twice", async () => {
    const dir = await withEnvelope([measured({ value: 0.4 }), measured({ value: 0.6 })]);
    await expect(ingestEnvelope(dir, STORE, "reports/measurements.json", unit))
      .rejects.toThrow(/twice in one envelope/i);
  });

  it("stores nothing at all when a later entry is invalid", async () => {
    const dir = await withEnvelope([measured(), { ...measured(), metric: "smuggled" }]);
    await expect(ingestEnvelope(dir, STORE, "reports/measurements.json", unit)).rejects.toThrow();
    // Validating inside the append loop left the first entry permanently
    // stored, so a rejected envelope had still changed the store.
    const { readAllObservations } = await import("../src/lib/workflow/observations.js");
    expect(await readAllObservations(dir, STORE)).toEqual([]);
  });
});
