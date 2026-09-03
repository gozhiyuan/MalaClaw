import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { matchesEnvelope } from "../schema.js";
import type { ContractOutcome } from "./outcomes.js";
import type { EffectUnit, TaskWorkspace } from "./task-workspace.js";

export type EffectDiff = {
  declared: string[];
  owned: string[];
  undeclared: string[];
  /** Paths present at materialization and absent now. */
  deleted: string[];
};

const COMMITS = path.join(".malaclaw", "commits");
const ABSENT = "__absent__";

async function inventory(root: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  async function scan(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await scan(full); continue; }
      const rel = path.relative(root, full).split(path.sep).join("/");
      found.set(rel, crypto.createHash("sha256").update(await fs.readFile(full)).digest("hex"));
    }
  }
  await scan(root);
  return found;
}

export async function diffTaskWorkspace(
  workspace: TaskWorkspace, unit: EffectUnit,
): Promise<EffectDiff> {
  const after = await inventory(workspace.root);
  const baseline = workspace.baseline;

  const changed: string[] = [];
  const deleted: string[] = [];
  for (const [rel, digest] of after) {
    // Compared against the canonical bytes captured at materialization, never
    // against the task copy itself.
    if (!baseline.has(rel) || digest !== baseline.get(rel)) changed.push(rel);
  }
  for (const rel of baseline.keys()) if (!after.has(rel)) deleted.push(rel);

  const declaredPaths = new Set(unit.writes);
  const diff: EffectDiff = { declared: [], owned: [], undeclared: [], deleted: deleted.sort() };
  for (const rel of [...changed, ...deleted].sort()) {
    if (declaredPaths.has(rel)) diff.declared.push(rel);
    else if (unit.owns.some((pattern) => matchesEnvelope(pattern, rel))) diff.owned.push(rel);
    else diff.undeclared.push(rel);
  }
  return diff;
}

/** No exemption for an empty envelope. A mutation that declares no ownership
 * has declared that it changes nothing, and any change is undeclared. */
export function validateDiff(diff: EffectDiff, _unit: EffectUnit): ContractOutcome | null {
  return diff.undeclared.length > 0 ? "undeclared_write" : null;
}

export const CommitManifest = z.object({
  invocation_id: z.string().min(1),
  planned: z.array(z.string().min(1)),
  done: z.array(z.string().min(1)),
  deletions: z.array(z.string().min(1)).default([]),
  /** Where the NEW bytes live, under `.malaclaw/commits/<id>/staged/`.
   *
   * A task workspace is a temp directory that does not survive a process
   * restart, so a manifest pointing at one could detect an interrupted commit
   * but never finish it. Staging inside the workspace is what makes `finish` a
   * real option rather than a word. */
  staged_root: z.string().min(1),
}).strict();
export type CommitManifest = z.infer<typeof CommitManifest>;

const commitDir = (canonicalDir: string, id: string) => path.join(canonicalDir, COMMITS, id);

/** Copies each planned path's current canonical bytes under
 * `.malaclaw/commits/<invocation>/backup/`, writing an `absent` marker for a
 * path that does not yet exist. Without backups a partial commit is detectable
 * but not reversible. */
export async function stageBackups(
  canonicalDir: string, invocationId: string, planned: string[],
): Promise<void> {
  const backup = path.join(commitDir(canonicalDir, invocationId), "backup");
  for (const rel of planned) {
    const source = path.join(canonicalDir, rel);
    const target = path.join(backup, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const bytes = await fs.readFile(source).catch(() => null);
    // An absent marker, not a missing file: "there was nothing here" and "the
    // backup step never ran" must not look the same to recovery.
    if (bytes === null) await fs.writeFile(`${target}.${ABSENT}`, "", "utf-8");
    else await fs.writeFile(target, bytes);
  }
}

/** Copies the task workspace's new bytes for every planned non-deleted path
 * under `.malaclaw/commits/<invocation>/staged/`, returning that directory.
 * Recovery reads from here, not from the task workspace, which a restart
 * destroys. */
export async function stageNewBytes(
  canonicalDir: string, workspace: TaskWorkspace, planned: string[], deletions: string[],
): Promise<string> {
  const staged = path.join(commitDir(canonicalDir, workspace.invocationId), "staged");
  for (const rel of planned) {
    if (deletions.includes(rel)) continue;
    const target = path.join(staged, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(workspace.root, rel), target);
  }
  return path.relative(canonicalDir, staged).split(path.sep).join("/");
}

export async function writeCommitManifest(
  canonicalDir: string, invocationId: string, manifest: Omit<CommitManifest, "invocation_id">,
): Promise<void> {
  const dir = commitDir(canonicalDir, invocationId);
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, "manifest.json");
  const temporary = `${target}.tmp-${process.pid}`;
  await fs.writeFile(temporary,
    `${JSON.stringify(CommitManifest.parse({ invocation_id: invocationId, ...manifest }), null, 2)}\n`, "utf-8");
  await fs.rename(temporary, target);
}

export async function clearCommitManifest(canonicalDir: string, invocationId: string): Promise<void> {
  await fs.rm(commitDir(canonicalDir, invocationId), { recursive: true, force: true });
}

export async function pendingCommits(canonicalDir: string): Promise<CommitManifest[]> {
  const dir = path.join(canonicalDir, COMMITS);
  const ids = await fs.readdir(dir).catch(() => [] as string[]);
  const found: CommitManifest[] = [];
  for (const id of ids) {
    const raw = await fs.readFile(path.join(dir, id, "manifest.json"), "utf-8").catch(() => null);
    if (raw !== null) found.push(CommitManifest.parse(JSON.parse(raw)));
  }
  return found;
}

/** A rejected attempt commits none of its changes, including the valid ones.
 *
 * This is NOT atomic across files: no filesystem primitive gives multi-file
 * atomicity. The guarantee is *recoverable*. Before the first write, the
 * manifest records every planned path together with a backup of its current
 * canonical bytes (or an `absent` marker); each file's completion is journaled
 * as it lands, deletions included. A manifest found at startup means a commit
 * was interrupted, and the engine either finishes it or restores every
 * completed file from its backup — never guesses which half happened. */
export async function commitEffects(
  canonicalDir: string, workspace: TaskWorkspace, diff: EffectDiff,
  opts: { failAfter?: number } = {},
): Promise<string[]> {
  if (diff.undeclared.length > 0) throw new Error("refusing to commit a diff with undeclared writes");
  const planned = [...diff.declared, ...diff.owned];
  // Before the first write: back up the current canonical bytes so a partial
  // commit is reversible, and stage the new bytes so it is also finishable
  // after the task workspace is gone.
  await stageBackups(canonicalDir, workspace.invocationId, planned);
  const staged_root = await stageNewBytes(canonicalDir, workspace, planned, diff.deleted);
  const manifest = { planned, deletions: diff.deleted, staged_root };
  await writeCommitManifest(canonicalDir, workspace.invocationId, { ...manifest, done: [] });
  const committed: string[] = [];
  for (const rel of planned) {
    const target = path.join(canonicalDir, rel);
    if (diff.deleted.includes(rel)) {
      await fs.rm(target, { force: true });
      committed.push(rel);
      // A deletion is a committed step like any other; skipping the journal
      // here would make it invisible to recovery.
      await writeCommitManifest(canonicalDir, workspace.invocationId, { ...manifest, done: [...committed] });
    } else {
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
      await fs.copyFile(path.join(workspace.root, rel), temporary);
      await fs.rename(temporary, target);
      committed.push(rel);
      // Spread the manifest rather than rebuilding it: the regular-file branch
      // previously dropped `deletions`, so recovery lost half the plan.
      await writeCommitManifest(canonicalDir, workspace.invocationId, { ...manifest, done: [...committed] });
    }
    // Test-only crash injection, so the interrupted paths below are exercised
    // rather than assumed.
    if (opts.failAfter !== undefined && committed.length >= opts.failAfter) {
      throw new Error(`commit interrupted after ${committed.length} file(s)`);
    }
  }
  await clearCommitManifest(canonicalDir, workspace.invocationId);
  return committed.sort();
}

/** Called at engine startup, before any unit runs. `finish` applies the
 * remaining planned files from `staged_root`; `rollback` restores every
 * completed file from its backup and removes files that were absent before.
 * Both read only from the workspace, so neither depends on a task directory
 * that a restart deleted. */
export async function reconcileCommit(
  canonicalDir: string, manifest: CommitManifest, mode: "finish" | "rollback",
): Promise<void> {
  const dir = commitDir(canonicalDir, manifest.invocation_id);
  if (mode === "finish") {
    for (const rel of manifest.planned) {
      if (manifest.done.includes(rel)) continue;
      const target = path.join(canonicalDir, rel);
      if (manifest.deletions.includes(rel)) { await fs.rm(target, { force: true }); continue; }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(path.join(canonicalDir, manifest.staged_root, rel), target);
    }
  } else {
    // Only what landed is restored. A path the commit never reached still
    // holds its original bytes, and rewriting it would be a second change.
    for (const rel of manifest.done) {
      const target = path.join(canonicalDir, rel);
      const backup = path.join(dir, "backup", rel);
      if (await fs.stat(`${backup}.${ABSENT}`).then(() => true, () => false)) {
        await fs.rm(target, { force: true });
        continue;
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(backup, target);
    }
  }
  await clearCommitManifest(canonicalDir, manifest.invocation_id);
}
