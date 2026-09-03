import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalJson } from "../src/lib/workflow/canonical.js";
import {
  Observation, appendObservation, currentObservation, readAllObservations,
  reserveSequence, snapshotFor,
} from "../src/lib/workflow/observations.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-obs-"));
  dirs.push(dir);
  return dir;
}
const STORE = ".malaclaw/observations";
const record = (overrides: Record<string, unknown> = {}) => Observation.parse({
  metric: "test_coverage", scope_key: "", value: 0.62, evaluator: "coverage",
  evaluator_digest: "a".repeat(64), input_digest: "b".repeat(64),
  sequence: 1, measured_at: new Date().toISOString(), ...overrides,
});

describe("canonical json", () => {
  it("sorts keys at every depth and preserves nested values", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
    // JSON.stringify(value, keyArray) filters keys at EVERY depth and would
    // silently discard nested model configuration.
    expect(canonicalJson({ model: { name: "opus", params: { effort: "high" } } })).toContain("effort");
  });

  it("preserves array order and distinguishes null from missing", () => {
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
    expect(canonicalJson({ a: null })).not.toBe(canonicalJson({}));
  });
});

describe("observation store", () => {
  it("writes an immutable content-addressed record", async () => {
    const dir = await workspace();
    const written = await appendObservation(dir, STORE, record());
    expect(path.basename(written)).toMatch(/^[0-9a-f]{64}\.json$/);
  });

  it("keys identity by metric AND scope", async () => {
    const dir = await workspace();
    await appendObservation(dir, STORE, record({ metric: "depth", scope_key: "section-03", value: 2 }));
    await appendObservation(dir, STORE, record({ metric: "depth", scope_key: "section-06", value: 5 }));
    const three = await currentObservation(dir, STORE, "depth", "section-03", "b".repeat(64), "a".repeat(64));
    const six = await currentObservation(dir, STORE, "depth", "section-06", "b".repeat(64), "a".repeat(64));
    // Without scope in identity these collapse and a repair in one section
    // appears to satisfy the other.
    expect(three?.value).toBe(2);
    expect(six?.value).toBe(5);
  });

  it("selects the current value only among matching digests", async () => {
    const dir = await workspace();
    // A -> B -> A: the stale B record has the higher sequence.
    await appendObservation(dir, STORE, record({ value: 3, input_digest: "b".repeat(64), sequence: 1 }));
    await appendObservation(dir, STORE, record({ value: 9, input_digest: "c".repeat(64), sequence: 2 }));
    const current = await currentObservation(dir, STORE, "test_coverage", "", "b".repeat(64), "a".repeat(64));
    expect(current?.value).toBe(3);
  });

  it("breaks ties by sequence among matching digests", async () => {
    const dir = await workspace();
    await appendObservation(dir, STORE, record({ value: 5, sequence: 4 }));
    await appendObservation(dir, STORE, record({ value: 6, sequence: 9 }));
    expect((await currentObservation(dir, STORE, "test_coverage", "", "b".repeat(64), "a".repeat(64)))?.value).toBe(6);
  });

  it("refuses a conflicting record at the same identity and sequence", async () => {
    const dir = await workspace();
    await appendObservation(dir, STORE, record({ value: 1 }));
    await expect(appendObservation(dir, STORE, record({ value: 2 }))).rejects.toThrow(/conflicting observation/);
  });

  it("accepts an identical rewrite idempotently, whenever it is replayed", async () => {
    const dir = await workspace();
    const first = await appendObservation(dir, STORE, record({ value: 1, measured_at: "2026-09-01T00:00:00.000Z" }));
    // A replay an hour later is the same observation: measured_at is provenance,
    // not identity, so it must not mint a second record.
    const replay = await appendObservation(dir, STORE, record({ value: 1, measured_at: "2026-09-01T01:00:00.000Z" }));
    expect(replay).toBe(first);
    expect(await readAllObservations(dir, STORE)).toHaveLength(1);
  });

  it("throws on a malformed stored record rather than skipping it", async () => {
    const dir = await workspace();
    const written = await appendObservation(dir, STORE, record());
    await fs.writeFile(path.join(dir, path.dirname(written), `${"f".repeat(64)}.json`), "{ not json", "utf-8");
    await expect(readAllObservations(dir, STORE)).rejects.toThrow(/malformed observation/);
  });

  it("builds a snapshot keyed by metric and scope", async () => {
    const dir = await workspace();
    await appendObservation(dir, STORE, record({ metric: "depth", scope_key: "section-03", value: 2 }));
    const snapshot = await snapshotFor(dir, STORE, [
      { metric: "depth", scope_key: "section-03", input_digest: "b".repeat(64), evaluator_digest: "a".repeat(64) },
    ]);
    expect(snapshot.get("depth section-03")).toBe(2);
  });

  it("omits a metric with no matching observation from the snapshot", async () => {
    const dir = await workspace();
    const snapshot = await snapshotFor(dir, STORE, [
      { metric: "depth", scope_key: "section-03", input_digest: "b".repeat(64), evaluator_digest: "a".repeat(64) },
    ]);
    expect(snapshot.has("depth section-03")).toBe(false);
  });

  it("allocates unique sequences under concurrency", async () => {
    const dir = await workspace();
    const claimed = await Promise.all(Array.from({ length: 25 }, () => reserveSequence(dir, STORE)));
    expect(new Set(claimed).size).toBe(25);
  });

  it("rejects an unsafe metric or evaluator name in a store path", () => {
    expect(() => Observation.parse({ ...record(), metric: "../escape" })).toThrow();
    expect(() => Observation.parse({ ...record(), evaluator: "a/b" })).toThrow();
  });
});
