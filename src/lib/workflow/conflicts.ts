import crypto from "node:crypto";
import { matchesEnvelope } from "../schema.js";
import { canonicalJson } from "./canonical.js";

export type ConflictUnit = {
  id: string;
  kind: "plain" | "mutation" | "measurement";
  owns: string[];
  writes: string[];
  reads: string[];
};

/** Two envelope sets overlap when any pattern from one covers any path or
 * pattern from the other. A prefix glob and an exact path inside it overlap,
 * which a naive string comparison misses. */
export function envelopesOverlap(a: string[], b: string[]): boolean {
  for (const left of a) {
    for (const right of b) {
      if (left === right) return true;
      if (matchesEnvelope(left, right) || matchesEnvelope(right, left)) return true;
      // Two prefix globs overlap when either prefix contains the other.
      if (left.endsWith("/**") && right.endsWith("/**")) {
        const l = left.slice(0, -2);
        const r = right.slice(0, -2);
        if (l.startsWith(r) || r.startsWith(l)) return true;
      }
    }
  }
  return false;
}

/** Everything a unit may change: its declared writes AND its ownership
 * envelope.
 *
 * `owns` alone is not the write set. The schema only requires writes to sit
 * inside `owns` when an envelope is declared at all, so a mutation may declare
 * `writes: [shared.json]` and no `owns` — and comparing envelopes alone then
 * reported no conflict between two units writing the same file, which is
 * exactly the race this graph exists to prevent. */
function writeEnvelope(unit: ConflictUnit): string[] {
  return [...unit.owns, ...unit.writes];
}

/** Prevention, not detection. Hashing afterward proves two workers raced; it
 * does not stop them.
 *
 * Two units conflict when one writes what the other writes OR reads. The
 * read/write case matters because a measurement reading a workspace a mutation
 * is changing sees a torn state; once snapshot-bound reads exist, that edge can
 * be relaxed to allow concurrency against an immutable snapshot. */
export function conflictGraph(units: ConflictUnit[]): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>(units.map((unit) => [unit.id, new Set<string>()]));
  for (let i = 0; i < units.length; i += 1) {
    for (let j = i + 1; j < units.length; j += 1) {
      const left = units[i]!;
      const right = units[j]!;
      const leftWrites = writeEnvelope(left);
      const rightWrites = writeEnvelope(right);
      const conflicts =
        envelopesOverlap(leftWrites, rightWrites)
        || envelopesOverlap(leftWrites, right.reads)
        || envelopesOverlap(rightWrites, left.reads);
      if (!conflicts) continue;
      graph.get(left.id)!.add(right.id);
      graph.get(right.id)!.add(left.id);
    }
  }
  return graph;
}

/** Greedy colouring. Each batch is an independent set in the conflict graph,
 * so every unit inside one may run concurrently. */
export function schedulableBatches(units: ConflictUnit[]): string[][] {
  const graph = conflictGraph(units);
  const batches: string[][] = [];
  for (const unit of units) {
    const batch = batches.find((candidate) =>
      candidate.every((member) => !graph.get(unit.id)!.has(member)));
    if (batch) batch.push(unit.id);
    else batches.push([unit.id]);
  }
  return batches;
}

/** Paths more than one unit claims to own. Declaring shared ownership is not
 * automatically wrong, but it cannot be scheduled concurrently: one exclusive
 * lease has to arbitrate.
 *
 * Overlap, not string equality. `shared/**` and `shared/registry.json` are two
 * units claiming the same file, and comparing the declarations literally sees
 * two unrelated patterns. */
export function exclusiveLeasePaths(units: ConflictUnit[]): string[] {
  const contended = new Set<string>();
  for (let i = 0; i < units.length; i += 1) {
    for (let j = i + 1; j < units.length; j += 1) {
      // Same write set as the conflict graph: a path contended through a bare
      // `writes` declaration still needs a lease to arbitrate it.
      for (const left of writeEnvelope(units[i]!)) {
        for (const right of writeEnvelope(units[j]!)) {
          if (!envelopesOverlap([left], [right])) continue;
          // The narrower declaration is the one a lease must name: it is the
          // actual contended path rather than the envelope containing it.
          contended.add(left.length >= right.length ? left : right);
        }
      }
    }
  }
  return [...contended].sort();
}

/** One id for a whole batch, identifying the BYTES it was materialized from.
 *
 * Hashing the membership list alone gives two executions over different content
 * the same "snapshot" id, so a join reducer could receive a stale snapshot and
 * believe it was the current one. The baselines each task workspace captured at
 * materialization are what actually identify the snapshot. */
export function joinSnapshotId(
  units: ConflictUnit[], baselines: ReadonlyMap<string, string>,
): string {
  return crypto.createHash("sha256").update(canonicalJson({
    units: [...units.map((unit) => unit.id)].sort(),
    content: [...baselines.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  })).digest("hex").slice(0, 32);
}
