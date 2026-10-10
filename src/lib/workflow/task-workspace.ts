import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { matchesEnvelope } from "../schema.js";
import { ArtifactSnapshot, snapshotGrantMatches, type TaskInputSource } from "./artifact-snapshot.js";

export type EffectUnit = {
  unitKey: string;
  reads: string[];
  writes: string[];
  owns: string[];
};

export type TaskWorkspace = {
  root: string;
  unitKey: string;
  invocationId: string;
  snapshotId: string;
  /** Path -> digest AT MATERIALIZATION. The baseline for the commit diff;
   * recomputing it from the task copy after the run would compare the copy
   * against itself. A Map, not an array, because every consumer looks a path
   * up rather than iterating. */
  baseline: Map<string, string>;
  /** Exact entries already present in the shared measurement envelope when
   * this task was materialized. A later measurement may preserve these bytes
   * while adding its own observation; ingestion uses this to distinguish a
   * carried entry from an undeclared new observation. */
  baselineMeasurementEntries: Map<string, string>;
  /** Accepted revision bindings, not mutable canonical projection bytes. */
  artifactSnapshot?: ArtifactSnapshot;
};

const ENGINE_STATE = ".malaclaw";

/** True only for "this path does not exist". An unreadable source directory
 * silently materializes an EMPTY task workspace, so the worker sees none of its
 * declared reads and every later diff is measured against nothing. */
function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** Does this path, followed all the way through, still land inside the
 * workspace? A broken link resolves to nothing and is excluded: there is no
 * content to materialize and no way to say where it would have pointed. */
async function resolvesInside(candidate: string, base: string): Promise<boolean> {
  try {
    const real = await fs.realpath(candidate);
    const realBase = await fs.realpath(base);
    return real === realBase || real.startsWith(`${realBase}${path.sep}`);
  } catch {
    return false;
  }
}

async function walk(dir: string, base: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw new Error(`cannot read ${dir} while materializing a task workspace: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  const found: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (rel === ENGINE_STATE || rel.startsWith(`${ENGINE_STATE}/`)) continue;
    // A symlink is a name here and a target somewhere else, and copyFile
    // follows the target. Treated as an ordinary file, a link inside the
    // workspace pulled outside content into the isolated copy — so the
    // declaration said one thing and the worker read another. Containment is
    // checked against the REAL path, exactly as it is for envelopes.
    if (entry.isSymbolicLink() && !(await resolvesInside(full, base))) continue;
    if (entry.isDirectory()) found.push(...await walk(full, base));
    else found.push(rel);
  }
  return found;
}

/** Every file in the canonical workspace, excluding engine state.
 *
 * Exported so the attempt's input digest is computed over exactly the set the
 * task workspace materializes: a digest taken over a different set than the
 * one the worker sees is a digest of something the attempt never ran on. */
export async function listWorkspaceFiles(canonicalDir: string): Promise<string[]> {
  return (await walk(canonicalDir, canonicalDir)).sort();
}

/** A worker sees only what it declared. This is what makes undeclared reads
 * impossible rather than merely detectable: post-hoc hashing of the live
 * workspace can observe writes, but nothing observes a read. */
export async function createTaskWorkspace(
  canonicalDir: string, unit: EffectUnit,
  opts: { invocationId: string; snapshotId: string; inputSource?: TaskInputSource },
): Promise<TaskWorkspace> {
  const artifactSnapshot = opts.inputSource ? ArtifactSnapshot.parse(opts.inputSource.snapshot) : undefined;
  if (artifactSnapshot && !snapshotGrantMatches(artifactSnapshot, unit))
    throw new Error("Accepted input snapshot does not match the task's declared grant");
  const available = artifactSnapshot
    ? artifactSnapshot.entries.filter(entry => entry.blob !== null).map(entry => entry.path)
    : await walk(canonicalDir, canonicalDir);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `malaclaw-task-${unit.unitKey}-`));
  const baseline = new Map<string, string>();
  const baselineMeasurementEntries = new Map<string, string>();
  try {
    for (const rel of available.sort()) {
      if (!unit.reads.some((pattern) => matchesEnvelope(pattern, rel))) continue;
      const target = path.join(root, rel);
      const bytes = opts.inputSource ? await opts.inputSource.read(rel) : await fs.readFile(path.join(canonicalDir, rel));
      const digest = crypto.createHash("sha256").update(bytes).digest("hex");
      if (artifactSnapshot) {
        const expected = artifactSnapshot.entries.find(entry => entry.path === rel)?.blob;
        if (!expected || expected.digest !== digest || expected.bytes !== bytes.length)
          throw new Error("Materialized bytes do not match the accepted artifact revision");
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      // Distinct catalog keys must not overwrite one physical input on a
      // case-insensitive filesystem. The task root starts empty.
      const file = await fs.open(target, "wx").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw new Error("Accepted input paths collide on this filesystem");
        throw error;
      });
      try { await file.writeFile(bytes); } finally { await file.close(); }
      baseline.set(rel, digest);
      if (rel === "reports/measurements.json") {
        try {
          const parsed = JSON.parse(bytes.toString("utf-8")) as { measurements?: unknown };
          if (Array.isArray(parsed.measurements)) {
            for (const entry of parsed.measurements) {
              if (entry === null || typeof entry !== "object") continue;
              const metric = (entry as { metric?: unknown }).metric;
              const scope = (entry as { scope_key?: unknown }).scope_key;
              if (typeof metric !== "string" || (scope !== undefined && typeof scope !== "string")) continue;
              baselineMeasurementEntries.set(`${metric} ${scope ?? ""}`,
                crypto.createHash("sha256").update(JSON.stringify(entry)).digest("hex"));
            }
          }
        } catch { /* malformed input remains the measurement command's problem */ }
      }
    }
    return {
      root, unitKey: unit.unitKey, invocationId: opts.invocationId, snapshotId: opts.snapshotId,
      baseline, baselineMeasurementEntries,
      ...(artifactSnapshot ? { artifactSnapshot } : {}),
    };
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
}

/** Inject only the kernel-issued producer receipts into an isolated task.
 *
 * Engine state itself is intentionally never materialized: handing a worker
 * state.json would expose mutable control-plane data.  Acquisitions do need a
 * narrow, immutable-at-materialization proof of who produced a model artifact,
 * so copy just the receipts and register their hashes in the diff baseline.
 * Any worker attempt to alter one is therefore an undeclared write.
 */
export async function injectProducerReceipts(
  canonicalDir: string, workspace: TaskWorkspace,
  /** What the consuming unit DECLARED it reads. A receipt names the paths its
   * producer read, and copying those in because the receipt says so hands a
   * measurement artifacts it never declared — which is the one guarantee this
   * whole mechanism exists to provide. */
  declaredReads: readonly string[] = [],
): Promise<void> {
  const sourceDir = path.join(canonicalDir, ENGINE_STATE, "flow", "artifacts");
  const names = await fs.readdir(sourceDir, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) return [] as import("node:fs").Dirent[];
    throw error;
  });
  const producerReads = new Set<string>();
  const injectedReceipts: string[] = [];
  for (const entry of names) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const source = path.join(sourceDir, entry.name);
    const rel = `${ENGINE_STATE}/flow/artifacts/${entry.name}`;
    const bytes = await fs.readFile(source);
    // The receipt is kernel-authored, but do not trust it to be well-shaped
    // just because it is JSON: malformed legacy artifacts are ignored here
    // and rejected by the consumer's strict receipt parser.
    let relevant = false;
    try {
      const parsed = JSON.parse(bytes.toString("utf-8")) as {
        producer_reads?: unknown;
        outputs?: unknown;
      };
      // A task needs receipts only for producers of artifacts it was actually
      // given. Copying every receipt unions every producer's broad read set
      // into an acquisition — including a different stage's
      // reports/measurements.json — and makes the consumer's merged envelope
      // look like an undeclared observation. Its raw producer output is
      // already in this task's baseline, so it is an exact relevance key.
      relevant = Array.isArray(parsed.outputs) && parsed.outputs.some((output) =>
        output !== null && typeof output === "object"
        && typeof (output as { path?: unknown }).path === "string"
        && workspace.baseline.has((output as { path: string }).path));
      if (relevant && Array.isArray(parsed.producer_reads)) {
        for (const read of parsed.producer_reads) if (typeof read === "string") producerReads.add(read);
      }
    } catch { /* consumer reports an invalid relevant receipt */ }
    if (!relevant) continue;
    const target = path.join(workspace.root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
    workspace.baseline.set(rel, crypto.createHash("sha256").update(bytes).digest("hex"));
    injectedReceipts.push(entry.name);
  }
  // Producer reads are NOT copied in on the receipt's say-so.
  //
  // A receipt naming `sources/**` would otherwise pull every source record into
  // a measurement that declared none — the receipt is kernel-authored, but what
  // it names is the PRODUCER's business, and trusting it here makes "a worker
  // sees only what its unit declared" false for every unit that consumes one.
  // A path the consumer already declared is copied by the ordinary read loop;
  // anything else stays out, and the acquisition is told which paths it cannot
  // verify so it can fail closed and name the missing declaration.
  const undeclared = [...producerReads]
    .filter((pattern) => !declaredReads.some((declared) => declared === pattern))
    .sort();

  // The index is deliberately present even when no producer has a receipt.
  // Its presence tells a domain acquisition that it is inside a kernel task
  // workspace and must fail closed rather than taking the legacy no-kernel
  // compatibility path.
  const indexRel = `${ENGINE_STATE}/flow/producer-receipts.json`;
  const indexBytes = Buffer.from(`${JSON.stringify({
    version: 1,
    receipts: injectedReceipts.sort(),
    // Paths a producer read that this unit did not declare. Present so an
    // acquisition can say "I cannot verify this producer's inputs because my
    // own manifest does not declare them" rather than silently verifying
    // against bytes it was handed without asking.
    undeclared_producer_reads: undeclared,
  })}\n`, "utf-8");
  const indexTarget = path.join(workspace.root, indexRel);
  await fs.mkdir(path.dirname(indexTarget), { recursive: true });
  await fs.writeFile(indexTarget, indexBytes);
  workspace.baseline.set(indexRel, crypto.createHash("sha256").update(indexBytes).digest("hex"));
}

/** Where the engine publishes derived, read-only facts about itself. */
const ENGINE_SNAPSHOT_DIR = `${ENGINE_STATE}/flow/engine-snapshot`;
/** The measured history behind an objective, for diagnosis. */
export const OBSERVATION_SNAPSHOT = `${ENGINE_SNAPSHOT_DIR}/observations.json`;
/** Completed-unit provenance, for recovering durable records. */
export const CHECKPOINT_SNAPSHOT = `${ENGINE_SNAPSHOT_DIR}/checkpoints.json`;

/**
 * Publish narrow, immutable engine facts into a task that declared them.
 *
 * Some units genuinely need to know something only the engine knows: what a
 * metric has measured across earlier rounds, which units have completed and
 * what they produced. They cannot have the store those facts live in.
 * `.malaclaw` is skipped while walking the canonical workspace, before any
 * declared read is matched, so declaring `.malaclaw/observations/**` selects
 * nothing — and it should, because handing a worker the observation log or
 * `state.json` hands it the mutable control plane. A diagnosis unit that could
 * edit its own measured history would be grading itself.
 *
 * So the engine DERIVES the fact and writes it here, exactly as it does for
 * producer receipts:
 *
 *   - only when the unit's own declaration names the snapshot, so this cannot
 *     widen what a worker sees;
 *   - as a value the engine computed, never a copy of the live store;
 *   - registered in the diff baseline, so any attempt to alter it is an
 *     ordinary `undeclared_write` and the attempt is refused.
 *
 * Returns the snapshot paths actually written.
 */
export async function injectEngineStateSnapshot(
  workspace: TaskWorkspace,
  /** What the consuming unit DECLARED it reads. */
  declaredReads: readonly string[],
  /**
   * How to derive each fact, NOT the facts themselves.
   *
   * Lazy on purpose: this runs on every dispatch, and almost no unit declares
   * a snapshot. Reading the whole observation store to build something nobody
   * asked for wastes the work and, worse, propagates that store's failures
   * into units that never wanted it.
   */
  derive: {
    observations?: () => Promise<readonly unknown[]> | readonly unknown[];
    checkpoints?: () => Promise<readonly unknown[]> | readonly unknown[];
  },
): Promise<string[]> {
  const candidates: Array<{ rel: string; key: string; derive?: () => Promise<readonly unknown[]> | readonly unknown[] }> = [
    { rel: OBSERVATION_SNAPSHOT, key: "observations", derive: derive.observations },
    { rel: CHECKPOINT_SNAPSHOT, key: "checkpoints", derive: derive.checkpoints },
  ];

  const written: string[] = [];
  for (const candidate of candidates) {
    if (candidate.derive === undefined) continue;
    // The unit asked for this specific fact, or it does not get it. A unit
    // that declared none is handed nothing, exactly like any other path.
    if (!declaredReads.some((pattern) => matchesEnvelope(pattern, candidate.rel))) continue;

    // A store this snapshot cannot be built from must not take the unit down
    // with it. The snapshot is still written, carrying the reason it is
    // empty, so the consumer can fail closed and say what it could not read —
    // the same contract producer receipts use for undeclared producer reads.
    let body: Record<string, unknown>;
    try {
      body = { version: 1, [candidate.key]: await candidate.derive() };
    } catch (error) {
      body = {
        version: 1, [candidate.key]: [],
        unavailable: error instanceof Error ? error.message.split("\n")[0] : String(error),
      };
    }

    const bytes = Buffer.from(`${JSON.stringify(body, null, 2)}\n`, "utf-8");
    const target = path.join(workspace.root, candidate.rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
    // Baselined, therefore immutable: the commit diff reports any edit as a
    // write the unit never declared.
    workspace.baseline.set(candidate.rel, crypto.createHash("sha256").update(bytes).digest("hex"));
    written.push(candidate.rel);
  }
  return written;
}

export async function destroyTaskWorkspace(workspace: TaskWorkspace): Promise<void> {
  await fs.rm(workspace.root, { recursive: true, force: true });
}

export function newSnapshotId(): string {
  return crypto.randomUUID();
}
