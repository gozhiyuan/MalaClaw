import crypto from "node:crypto";
import { z } from "zod";
import { matchesEnvelope } from "../schema.js";
import { canonicalJson } from "./canonical.js";
import { isSafeWorkspacePath } from "./safe-paths.js";
import { ArtifactPath } from "./artifact-paths.js";
import { ArtifactRevisions, BlobReference } from "./artifact-revisions.js";
import type { ExecutionStore, ExecutionTransaction } from "./execution-store.js";
import type { EffectUnit } from "./task-workspace.js";

const pattern = z.string().refine(isSafeWorkspacePath).refine(p => !p.includes("\0"));
const SnapshotBody = z.object({
  version: z.literal(1), unit_key: z.string().min(1),
  reads: z.array(pattern), writes: z.array(pattern), owns: z.array(pattern),
  entries: z.array(z.object({ path: ArtifactPath, revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    blob: BlobReference.nullable() }).strict()),
}).strict();
const sorted = (values: readonly string[]) => [...new Set(values)].sort();
function digest(body: z.infer<typeof SnapshotBody>): string {
  return crypto.createHash("sha256").update(canonicalJson(body)).digest("hex");
}
export const ArtifactSnapshot = SnapshotBody.extend({ digest: z.string().regex(/^[a-f0-9]{64}$/) })
  .superRefine((snapshot, ctx) => {
    const { digest: supplied, ...body } = snapshot;
    if (digest(body) !== supplied) ctx.addIssue({ code: "custom", message: "Artifact snapshot digest mismatch" });
    for (const field of ["reads", "writes", "owns"] as const)
      if (canonicalJson(snapshot[field]) !== canonicalJson(sorted(snapshot[field])))
        ctx.addIssue({ code: "custom", message: `Artifact snapshot ${field} must be sorted and unique` });
    const paths = snapshot.entries.map(entry => entry.path);
    if (canonicalJson(paths) !== canonicalJson(sorted(paths)))
      ctx.addIssue({ code: "custom", message: "Artifact snapshot entries must be sorted and unique" });
    for (const entry of snapshot.entries)
      if (![...snapshot.reads, ...snapshot.writes, ...snapshot.owns].some(grant => matchesEnvelope(grant, entry.path)))
        ctx.addIssue({ code: "custom", message: "Artifact snapshot contains an undeclared path" });
  });
export type ArtifactSnapshot = z.infer<typeof ArtifactSnapshot>;
const AcceptedReference = BlobReference.extend({ invocation_id: z.string().min(1) }).strict();

export function snapshotGrantMatches(snapshot: ArtifactSnapshot, unit: EffectUnit): boolean {
  return snapshot.unit_key === unit.unitKey && ["reads", "writes", "owns"].every(field =>
    canonicalJson(snapshot[field as "reads" | "writes" | "owns"]) === canonicalJson(sorted(unit[field as "reads" | "writes" | "owns"])));
}

/** Capture metadata in ONE transaction; tombstones and newly matching glob
 * entries participate in the fingerprint, preventing delete/recreate and
 * absent-to-present dependencies from escaping the acceptance fence. */
export function captureArtifactSnapshot(tx: ExecutionTransaction, unit: EffectUnit): ArtifactSnapshot {
  const grants = { reads: sorted(unit.reads), writes: sorted(unit.writes), owns: sorted(unit.owns) };
  const entries = tx.list("artifact_refs").flatMap(record => {
    const relative = ArtifactPath.parse(record.key);
    if (![...grants.reads, ...grants.writes, ...grants.owns].some(grant => matchesEnvelope(grant, relative))) return [];
    const reference = record.value === null ? null : AcceptedReference.parse(record.value);
    return [{ path: relative, revision: record.revision,
      blob: reference === null ? null : { digest: reference.digest, bytes: reference.bytes } }];
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const body = SnapshotBody.parse({ version: 1, unit_key: unit.unitKey, ...grants, entries });
  return ArtifactSnapshot.parse({ ...body, digest: digest(body) });
}

export function artifactSnapshotIsCurrent(tx: ExecutionTransaction, snapshot: ArtifactSnapshot): boolean {
  const validated = ArtifactSnapshot.parse(snapshot);
  return captureArtifactSnapshot(tx, { unitKey: validated.unit_key,
    reads: validated.reads, writes: validated.writes, owns: validated.owns }).digest === validated.digest;
}

/** Expected post-effect dependencies: own accepted revisions are allowed to
 * advance, but another writer's changes must not finalize this attempt. */
export function advanceArtifactSnapshot(
  input: ArtifactSnapshot, changes: ReadonlyArray<{ path: string; previous_revision: number; blob: BlobReference | null }>,
): ArtifactSnapshot {
  const snapshot = ArtifactSnapshot.parse(input);
  const entries = new Map(snapshot.entries.map(entry => [entry.path, entry]));
  for (const change of changes) {
    if (![...snapshot.writes, ...snapshot.owns].some(grant => matchesEnvelope(grant, change.path)))
      throw new Error("Accepted change is outside the captured write grant");
    if ((entries.get(change.path)?.revision ?? 0) !== change.previous_revision)
      throw new Error("Accepted change conflicts with its captured output base");
    entries.set(change.path, { path: change.path, revision: change.previous_revision + 1, blob: change.blob });
  }
  const { digest: _old, ...body } = snapshot;
  const updated = { ...body, entries: [...entries.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) };
  return ArtifactSnapshot.parse({ ...updated, digest: digest(updated) });
}

export interface TaskInputSource {
  readonly snapshot: ArtifactSnapshot;
  read(relative: string): Promise<Buffer>;
}

/** Reads only the captured accepted revisions, never a canonical projection.
 * Snapshot getters return copies; caller mutation cannot rebind the source. */
export class AcceptedArtifactInputs implements TaskInputSource {
  private readonly captured: ArtifactSnapshot;
  constructor(snapshot: ArtifactSnapshot, private readonly revisions: ArtifactRevisions) {
    this.captured = ArtifactSnapshot.parse(snapshot);
  }
  static capture(store: ExecutionStore, revisions: ArtifactRevisions, unit: EffectUnit): AcceptedArtifactInputs {
    return new AcceptedArtifactInputs(store.transaction(tx => captureArtifactSnapshot(tx, unit)), revisions);
  }
  get snapshot(): ArtifactSnapshot { return ArtifactSnapshot.parse(this.captured); }
  async read(relative: string): Promise<Buffer> {
    const entry = this.captured.entries.find(entry => entry.path === relative);
    if (!entry?.blob || !this.captured.reads.some(grant => matchesEnvelope(grant, relative)))
      throw new Error("Artifact is absent or outside the captured read grant");
    return this.revisions.read(entry.blob);
  }
}
