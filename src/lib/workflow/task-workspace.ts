import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { matchesEnvelope } from "../schema.js";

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
};

const ENGINE_STATE = ".malaclaw";

/** True only for "this path does not exist". An unreadable source directory
 * silently materializes an EMPTY task workspace, so the worker sees none of its
 * declared reads and every later diff is measured against nothing. */
function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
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
    if (entry.isDirectory()) found.push(...await walk(full, base));
    else found.push(rel);
  }
  return found;
}

/** A worker sees only what it declared. This is what makes undeclared reads
 * impossible rather than merely detectable: post-hoc hashing of the live
 * workspace can observe writes, but nothing observes a read. */
export async function createTaskWorkspace(
  canonicalDir: string, unit: EffectUnit, opts: { invocationId: string; snapshotId: string },
): Promise<TaskWorkspace> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `malaclaw-task-${unit.unitKey}-`));
  const available = await walk(canonicalDir, canonicalDir);
  const baseline = new Map<string, string>();
  for (const rel of available.sort()) {
    if (!unit.reads.some((pattern) => matchesEnvelope(pattern, rel))) continue;
    const source = path.join(canonicalDir, rel);
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target);
    // Digest the CANONICAL bytes at copy time; this is the diff baseline.
    baseline.set(rel, crypto.createHash("sha256").update(await fs.readFile(source)).digest("hex"));
  }
  return { root, unitKey: unit.unitKey, invocationId: opts.invocationId, snapshotId: opts.snapshotId, baseline };
}

export async function destroyTaskWorkspace(workspace: TaskWorkspace): Promise<void> {
  await fs.rm(workspace.root, { recursive: true, force: true });
}

export function newSnapshotId(): string {
  return crypto.randomUUID();
}
