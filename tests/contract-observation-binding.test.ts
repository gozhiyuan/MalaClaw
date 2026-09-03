import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  Observation, appendObservation, observationRecordId, bindBefore, bindFrom, resolveBinding,
} from "../src/lib/workflow/observations.js";
import { ingestEnvelope } from "../src/lib/workflow/measurements.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
const STORE = ".malaclaw/observations";
const record = (o: Record<string, unknown> = {}) => Observation.parse({
  metric: "test_coverage", scope_key: "", value: 0.5, evaluator: "coverage",
  evaluator_digest: "a".repeat(64), input_digest: "b".repeat(64),
  sequence: 1, measured_at: new Date().toISOString(), ...o,
});
async function workspace(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `malaclaw-${prefix}-`));
  dirs.push(dir);
  return dir;
}

describe("observation binding", () => {
  const expectation = { metric: "test_coverage", scope_key: "",
                        input_digest: "b".repeat(64), evaluator_digest: "a".repeat(64) };

  it("binds the before state by expected digests, not by newest", async () => {
    const dir = await workspace("bind");
    await appendObservation(dir, STORE, record({ value: 0.5, sequence: 1 }));
    const [binding] = await bindBefore(dir, STORE, [expectation]);
    expect((await resolveBinding(dir, STORE, binding))?.value).toBe(0.5);
  });

  it("binds to null when no observation matches the expected digests", async () => {
    const dir = await workspace("bind-none");
    await appendObservation(dir, STORE, record({ value: 0.5, input_digest: "f".repeat(64) }));
    // A record for a different input is not this attempt's before state.
    expect((await bindBefore(dir, STORE, [expectation]))[0].record_id).toBeNull();
  });

  it("does not bind a stale record across an A to B to A change", async () => {
    const dir = await workspace("bind-aba");
    await appendObservation(dir, STORE, record({ value: 0.5, input_digest: "b".repeat(64), sequence: 1 }));
    await appendObservation(dir, STORE, record({ value: 0.1, input_digest: "c".repeat(64), sequence: 2 }));
    // Newest by sequence is the B record; the expected digest is A's.
    const [binding] = await bindBefore(dir, STORE, [expectation]);
    expect((await resolveBinding(dir, STORE, binding))?.value).toBe(0.5);
  });

  it("keeps the before binding stable when a newer record is appended", async () => {
    const dir = await workspace("bind-stable");
    await appendObservation(dir, STORE, record({ value: 0.5, sequence: 1 }));
    const [before] = await bindBefore(dir, STORE, [expectation]);
    await appendObservation(dir, STORE, record({ value: 0.9, sequence: 2, input_digest: "c".repeat(64) }));
    expect((await resolveBinding(dir, STORE, before))?.value).toBe(0.5);
  });

  it("binds the after state from the records ingestion appended", async () => {
    const appended = [record({ value: 0.95, sequence: 7 })];
    const [binding] = bindFrom(appended);
    expect(binding.record_id).toBe(observationRecordId(appended[0]));
  });

  it("is unaffected by a concurrent unit appending the same metric", async () => {
    const canonical = await workspace("bind-race");
    const mine = record({ value: 0.95, sequence: 7 });
    const theirs = record({ value: 0.20, sequence: 9, input_digest: "d".repeat(64) });
    await appendObservation(canonical, STORE, mine);
    await appendObservation(canonical, STORE, theirs);
    // Re-querying "newest for this metric" would return the other unit's
    // record; binding from `appended` cannot.
    const [binding] = bindFrom([mine]);
    expect((await resolveBinding(canonical, STORE, binding))?.value).toBe(0.95);
  });

  it("gives a record a stable content-addressed id", () => {
    expect(observationRecordId(record())).toBe(observationRecordId(record()));
    expect(observationRecordId(record())).not.toBe(observationRecordId(record({ value: 0.7 })));
  });

  it("ingests an envelope from the measurement task workspace", async () => {
    const canonical = await workspace("canon");
    const task = await workspace("task");
    await fs.mkdir(path.join(task, "reports"), { recursive: true });
    await fs.writeFile(path.join(task, "reports/measurements.json"), JSON.stringify({
      version: 1, measurements: [{
        metric: "test_coverage", scope_key: "", status: "measured", value: 0.95,
        evaluator: "coverage", evaluator_digest: "a".repeat(64), input_digest: "b".repeat(64),
        measurement_kind: "script",
      }],
    }), "utf-8");
    // The measurement unit runs in isolation, so its envelope is never in the
    // canonical workspace when ingestion happens.
    const result = await ingestEnvelope(canonical, STORE,
      path.join(task, "reports/measurements.json"), { unitKey: "m", writes_observations: ["test_coverage"] });
    expect(result.appended).toHaveLength(1);
    // ...and the record lands in the CANONICAL store, not the task copy.
    await expect(fs.access(path.join(task, STORE))).rejects.toThrow();
  });

  it("records the before and after bindings on the attempt", async () => {
    const { AttemptTransition } = await import("../src/lib/workflow/attempts.js");
    expect(AttemptTransition.safeParse({
      invocation_id: "i1", idempotency_key: "k", unit_key: "u", to: "measured",
      at: new Date().toISOString(), intended_effects: [], applied_effects: [],
      observation_bindings: {
        before: [{ metric: "test_coverage", scope_key: "", record_id: "abc" }],
        after: [{ metric: "test_coverage", scope_key: "", record_id: "def" }],
      },
    }).success).toBe(true);
  });
});
