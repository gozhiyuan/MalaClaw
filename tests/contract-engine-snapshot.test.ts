import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CHECKPOINT_SNAPSHOT,
  OBSERVATION_SNAPSHOT,
  createTaskWorkspace,
  injectEngineStateSnapshot,
} from "../src/lib/workflow/task-workspace.js";
import { diffTaskWorkspace, validateDiff } from "../src/lib/workflow/effects.js";
import { appendObservation, readAllObservations } from "../src/lib/workflow/observations.js";
import { appendVerification } from "../src/lib/workflow/verifications.js";

/**
 * Two units legitimately need engine facts, and neither can have the store.
 *
 * `.malaclaw` is skipped while walking the canonical workspace, BEFORE any
 * declared read is matched. So a unit that declares
 * `.malaclaw/flow/checkpoints/**` receives nothing — the declaration parses,
 * the glob matches nothing, and the worker fails at runtime claiming the
 * checkpoints do not exist. Widening materialization to fix that would hand
 * workers the mutable control plane, which is the one thing this boundary
 * exists to prevent.
 *
 * The answer is the same shape as producer receipts: the ENGINE derives a
 * narrow, read-only fact, writes it to a well-known path, and registers its
 * digest in the diff baseline so any attempt to alter it is an undeclared
 * write. A unit still sees only what it declared.
 */

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const OBSERVATIONS = [
  { metric: "review_score", scope_key: "global", value: 0.62, sequence: 1 },
  { metric: "review_score", scope_key: "global", value: 0.71, sequence: 2 },
];

async function canonicalWithEngineState(): Promise<string> {
  const canonical = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-engine-snapshot-"));
  dirs.push(canonical);
  await fs.mkdir(path.join(canonical, "reports"), { recursive: true });
  await fs.writeFile(path.join(canonical, "reports", "metrics.json"), "{}", "utf-8");
  // Real engine state, which must never be materialized as-is.
  await fs.mkdir(path.join(canonical, ".malaclaw", "observations"), { recursive: true });
  await fs.writeFile(path.join(canonical, ".malaclaw", "observations", "log.jsonl"),
    OBSERVATIONS.map((item) => JSON.stringify(item)).join("\n"), "utf-8");
  await fs.mkdir(path.join(canonical, ".malaclaw", "flow", "checkpoints"), { recursive: true });
  await fs.writeFile(path.join(canonical, ".malaclaw", "flow", "checkpoints", "unit.json"), "{}", "utf-8");
  await fs.writeFile(path.join(canonical, ".malaclaw", "flow", "state.json"),
    JSON.stringify({ secret: "mutable control plane" }), "utf-8");
  return canonical;
}

describe("engine state reaches a worker only as a declared, immutable snapshot", () => {
  it("still refuses to materialize the raw engine state, however it is declared", async () => {
    const canonical = await canonicalWithEngineState();
    const unit = {
      unitKey: "diagnose",
      reads: [".malaclaw/**", ".malaclaw/observations/**", ".malaclaw/flow/state.json"],
      writes: [], owns: [], outputs: [],
    };

    const workspace = await createTaskWorkspace(canonical, unit, { invocationId: "inv-1", snapshotId: "snap-1" });
    dirs.push(workspace.root);

    // The declaration is honoured by matching nothing: the control plane is
    // not a thing a worker may ask for.
    await expect(fs.access(path.join(workspace.root, ".malaclaw", "flow", "state.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(path.join(workspace.root, ".malaclaw", "observations", "log.jsonl")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("exports an observation snapshot to a unit that declared it", async () => {
    const canonical = await canonicalWithEngineState();
    const unit = {
      unitKey: "diagnose", reads: [OBSERVATION_SNAPSHOT], writes: [], owns: [], outputs: [],
    };
    const workspace = await createTaskWorkspace(canonical, unit, { invocationId: "inv-2", snapshotId: "snap-2" });
    dirs.push(workspace.root);

    const written = await injectEngineStateSnapshot(workspace, unit.reads, { observations: () => OBSERVATIONS });

    expect(written).toContain(OBSERVATION_SNAPSHOT);
    const snapshot = JSON.parse(await fs.readFile(path.join(workspace.root, OBSERVATION_SNAPSHOT), "utf-8"));
    // The measured history the diagnosis stage silently lost.
    expect(snapshot.observations).toHaveLength(2);
    expect(snapshot.observations[1]).toMatchObject({ metric: "review_score", value: 0.71 });
  });

  it("exports nothing to a unit that declared no snapshot", async () => {
    const canonical = await canonicalWithEngineState();
    const unit = { unitKey: "build", reads: ["reports/**"], writes: [], owns: [], outputs: [] };
    const workspace = await createTaskWorkspace(canonical, unit, { invocationId: "inv-3", snapshotId: "snap-3" });
    dirs.push(workspace.root);

    const written = await injectEngineStateSnapshot(workspace, unit.reads, {
      observations: () => OBSERVATIONS, checkpoints: () => [{ unit: "x" }],
    });

    expect(written).toEqual([]);
    await expect(fs.access(path.join(workspace.root, OBSERVATION_SNAPSHOT)))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("exports a checkpoint snapshot independently of the observation one", async () => {
    const canonical = await canonicalWithEngineState();
    const unit = { unitKey: "backfill", reads: [CHECKPOINT_SNAPSHOT], writes: [], owns: [], outputs: [] };
    const workspace = await createTaskWorkspace(canonical, unit, { invocationId: "inv-4", snapshotId: "snap-4" });
    dirs.push(workspace.root);

    const written = await injectEngineStateSnapshot(workspace, unit.reads, {
      observations: () => OBSERVATIONS,
      checkpoints: () => [{ unit_key: "quality_semantic_screen", outputs: ["evidence/source-packets.json"] }],
    });

    expect(written).toEqual([CHECKPOINT_SNAPSHOT]);
    const snapshot = JSON.parse(await fs.readFile(path.join(workspace.root, CHECKPOINT_SNAPSHOT), "utf-8"));
    expect(snapshot.checkpoints).toHaveLength(1);
  });

  it("names why a fact is unavailable instead of failing the unit", async () => {
    // A store with one malformed record must not take down every unrelated
    // unit that happens to declare a snapshot. The consumer gets an explicit
    // empty snapshot with the reason, so it can fail closed and say what it
    // could not read.
    const canonical = await canonicalWithEngineState();
    const unit = { unitKey: "diagnose", reads: [OBSERVATION_SNAPSHOT], writes: [], owns: [], outputs: [] };
    const workspace = await createTaskWorkspace(canonical, unit, { invocationId: "inv-6", snapshotId: "snap-6" });
    dirs.push(workspace.root);

    const written = await injectEngineStateSnapshot(workspace, unit.reads, {
      observations: () => { throw new Error("malformed observation: verifications/x.json — Required"); },
    });

    expect(written).toEqual([OBSERVATION_SNAPSHOT]);
    const snapshot = JSON.parse(await fs.readFile(path.join(workspace.root, OBSERVATION_SNAPSHOT), "utf-8"));
    expect(snapshot.observations).toEqual([]);
    expect(snapshot.unavailable).toMatch(/malformed observation/);
  });

  it("makes an altered snapshot an undeclared write", async () => {
    const canonical = await canonicalWithEngineState();
    const unit = {
      unitKey: "diagnose", reads: [OBSERVATION_SNAPSHOT],
      writes: ["reviews/diagnosis.json"], owns: ["reviews/diagnosis.json"], outputs: [],
    };
    const workspace = await createTaskWorkspace(canonical, unit, { invocationId: "inv-5", snapshotId: "snap-5" });
    dirs.push(workspace.root);
    await injectEngineStateSnapshot(workspace, unit.reads, { observations: () => OBSERVATIONS });

    // A worker rewriting its own measured history would be grading itself.
    await fs.writeFile(path.join(workspace.root, OBSERVATION_SNAPSHOT),
      JSON.stringify({ version: 1, observations: [{ metric: "review_score", value: 0.99 }] }), "utf-8");

    const diff = await diffTaskWorkspace(workspace, unit);

    expect(diff.undeclared).toContain(OBSERVATION_SNAPSHOT);
    expect(validateDiff(diff, unit)).toBe("undeclared_write");
  });
});

/**
 * The observation store also holds verification results.
 *
 * `appendVerification` writes under `<observation_store>/verifications/...`,
 * and the observation reader recursed through everything below the store root
 * parsing each file as an `Observation`. A schema-valid verification record
 * therefore threw `malformed observation`, which the snapshot turned into an
 * `unavailable` export, which made diagnosis fail — on a completely healthy
 * workspace. No corruption required; recording a passed verification was
 * enough.
 */
const STORE = ".malaclaw/observations";

const OBSERVATION = {
  metric: "review_score", scope_key: "", value: 0.71,
  evaluator: "scorecard", evaluator_digest: "b".repeat(64), input_digest: "c".repeat(64),
  sequence: 1, measured_at: "2026-09-18T00:00:00.000Z",
};

const VERIFICATION = {
  verification_id: "bibliography_consistent", scope_key: "",
  request_id: "req-1", status: "passed" as const,
  input_digest: "c".repeat(64), verifier_digest: "d".repeat(64),
  sequence: 1, recorded_at: "2026-09-18T00:00:00.000Z",
};

describe("the observation reader does not treat verification records as observations", () => {
  it("reads observations from a store that also holds a real verification result", async () => {
    const canonical = await canonicalWithEngineState();
    await appendObservation(canonical, STORE, OBSERVATION);
    await appendVerification(canonical, STORE, VERIFICATION);

    const observations = await readAllObservations(canonical, STORE);

    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ metric: "review_score", value: 0.71 });
  });

  it("exports that history through the snapshot without reporting it unavailable", async () => {
    const canonical = await canonicalWithEngineState();
    await appendObservation(canonical, STORE, OBSERVATION);
    await appendVerification(canonical, STORE, VERIFICATION);
    const unit = { unitKey: "diagnose", reads: [OBSERVATION_SNAPSHOT], writes: [], owns: [], outputs: [] };
    const workspace = await createTaskWorkspace(canonical, unit, { invocationId: "inv-7", snapshotId: "snap-7" });
    dirs.push(workspace.root);

    // Exactly the engine's callback.
    await injectEngineStateSnapshot(workspace, unit.reads, {
      observations: () => readAllObservations(canonical, STORE),
    });

    const snapshot = JSON.parse(await fs.readFile(path.join(workspace.root, OBSERVATION_SNAPSHOT), "utf-8"));
    expect(snapshot.unavailable).toBeUndefined();
    expect(snapshot.observations).toHaveLength(1);
  });

  it("still fails closed on a genuinely malformed observation", async () => {
    // The fix must not become "ignore anything that does not parse".
    const canonical = await canonicalWithEngineState();
    await appendObservation(canonical, STORE, OBSERVATION);
    await fs.writeFile(
      path.join(canonical, STORE, "review_score", "_global", "c".repeat(64), "broken.json"),
      JSON.stringify({ metric: "review_score" }), "utf-8");

    await expect(readAllObservations(canonical, STORE)).rejects.toThrow(/malformed observation/);
  });
});
