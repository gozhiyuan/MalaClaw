import { describe, it, expect } from "vitest";
import {
  envelopesOverlap, conflictGraph, schedulableBatches, exclusiveLeasePaths, joinSnapshotId,
} from "../src/lib/workflow/conflicts.js";

const writeA = { id: "write_a", kind: "mutation" as const, owns: ["src/a/**"], writes: ["src/a/x.ts"], reads: ["shared/**"] };
const writeB = { id: "write_b", kind: "mutation" as const, owns: ["src/b/**"], writes: ["src/b/x.ts"], reads: ["shared/**"] };
const writeShared = { id: "write_shared", kind: "mutation" as const, owns: ["shared/registry.json"], writes: ["shared/registry.json"], reads: [] };
const writeSharedGlob = { id: "write_shared_2", kind: "mutation" as const, owns: ["shared/**"], writes: ["shared/other.json"], reads: [] };
const measureA = { id: "measure_a", kind: "measurement" as const, owns: [], writes: [], reads: ["src/a/**"] };
const measureC = { id: "measure_c", kind: "measurement" as const, owns: [], writes: [], reads: ["src/c/**"] };

describe("conflict scheduling", () => {
  it("detects overlap between an exact path and a covering glob", () => {
    expect(envelopesOverlap(["shared/registry.json"], ["shared/**"])).toBe(true);
    expect(envelopesOverlap(["src/a/**"], ["src/b/**"])).toBe(false);
  });

  it("batches mutations with disjoint envelopes together", () => {
    const batches = schedulableBatches([writeA, writeB]);
    expect(batches).toHaveLength(1);
    expect(batches[0].sort()).toEqual(["write_a", "write_b"]);
  });

  it("serializes two mutations whose envelopes overlap", () => {
    expect(schedulableBatches([writeShared, writeSharedGlob])).toHaveLength(2);
  });

  it("serializes a measurement that reads what a mutation writes", () => {
    // Without an immutable snapshot the measurement would read a half-written
    // workspace, so read/write overlap conflicts.
    expect(schedulableBatches([writeA, measureA])).toHaveLength(2);
  });

  it("batches a measurement that reads nothing a mutation writes", () => {
    expect(schedulableBatches([writeA, measureC])).toHaveLength(1);
  });

  it("batches two measurements together", () => {
    expect(schedulableBatches([measureA, measureC])).toHaveLength(1);
  });

  it("records the conflict edge in both directions", () => {
    const graph = conflictGraph([writeShared, writeSharedGlob]);
    expect(graph.get("write_shared")?.has("write_shared_2")).toBe(true);
    expect(graph.get("write_shared_2")?.has("write_shared")).toBe(true);
  });

  it("does not conflict two units that merely read the same paths", () => {
    expect(conflictGraph([writeA, writeB]).get("write_a")?.size ?? 0).toBe(0);
  });

  it("names paths owned by more than one unit as needing an exclusive lease", () => {
    expect(exclusiveLeasePaths([writeShared, { ...writeSharedGlob, owns: ["shared/registry.json"] }]))
      .toEqual(["shared/registry.json"]);
  });

  it("detects contended ownership that is overlapping rather than identical", () => {
    // `shared/**` and `shared/registry.json` are two units claiming one file;
    // comparing the declarations literally sees two unrelated patterns.
    expect(exclusiveLeasePaths([writeShared, writeSharedGlob])).toEqual(["shared/registry.json"]);
  });

  it("identifies a snapshot by its content, not by its membership list", () => {
    const before = new Map([["src/a/x.ts", "a".repeat(64)]]);
    const after = new Map([["src/a/x.ts", "b".repeat(64)]]);
    // Two executions over different bytes must not share a snapshot id, or a
    // join reducer takes a stale snapshot for the current one.
    expect(joinSnapshotId([writeA, writeB], before)).not.toBe(joinSnapshotId([writeA, writeB], after));
    // Order of membership still does not matter.
    expect(joinSnapshotId([writeA, writeB], before)).toBe(joinSnapshotId([writeB, writeA], before));
  });
});

describe("declared writes count as writes", () => {
  const bare = (id: string) => ({ id, kind: "mutation" as const, owns: [], writes: ["shared.json"], reads: [] });

  it("conflicts two units writing the same path with no ownership envelope", () => {
    // The schema permits `writes` without `owns`. Comparing envelopes alone
    // reported no edge here, so both units were scheduled at once and raced
    // for the same file.
    const graph = conflictGraph([bare("a"), bare("b")]);
    expect([...graph.get("a")!]).toEqual(["b"]);
    expect([...graph.get("b")!]).toEqual(["a"]);
    expect(schedulableBatches([bare("a"), bare("b")])).toEqual([["a"], ["b"]]);
  });

  it("conflicts a bare write against a reader of the same path", () => {
    const reader = { id: "r", kind: "measurement" as const, owns: [], writes: [], reads: ["shared.json"] };
    expect([...conflictGraph([bare("a"), reader]).get("a")!]).toEqual(["r"]);
  });

  it("names a path contended only through writes as needing an exclusive lease", () => {
    expect(exclusiveLeasePaths([bare("a"), bare("b")])).toEqual(["shared.json"]);
  });
});
