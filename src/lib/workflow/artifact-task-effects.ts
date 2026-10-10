import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { ArtifactRevisions } from "./artifact-revisions.js";
import { ArtifactSnapshot, snapshotGrantMatches } from "./artifact-snapshot.js";
import { ArtifactPath } from "./artifact-paths.js";
import { diffTaskWorkspace, validateDiff } from "./effects.js";
import { resolveWithin } from "./safe-paths.js";
import type { ArtifactChange } from "./artifact-acceptance.js";
import type { EffectUnit, TaskWorkspace } from "./task-workspace.js";

/** Stage the effects the existing task isolation/diff boundary permits.
 * Output CAS bases come from BEFORE dispatch, never from a fresh read at
 * acceptance. This function does not approve contracts or accept references. */
export async function stageTaskArtifacts(
  revisions: ArtifactRevisions, workspace: TaskWorkspace, unit: EffectUnit,
): Promise<ArtifactChange[]> {
  if (!workspace.artifactSnapshot) throw new Error("Revision staging requires an accepted task snapshot");
  const snapshot = ArtifactSnapshot.parse(workspace.artifactSnapshot);
  if (!snapshotGrantMatches(snapshot, unit) || workspace.unitKey !== unit.unitKey)
    throw new Error("Task artifact snapshot does not match the declared grant");
  const diff = await diffTaskWorkspace(workspace, unit);
  if (validateDiff(diff, unit)) throw new Error(`undeclared_write: ${diff.undeclared.join(", ")}`);
  const originals = new Map(snapshot.entries.map(entry => [entry.path, entry.revision]));
  const changes: ArtifactChange[] = [];
  for (const relative of [...diff.declared, ...diff.owned].sort()) {
    const key = ArtifactPath.parse(relative);
    if (diff.deleted.includes(relative)) {
      changes.push({ path: key, previous_revision: originals.get(key) ?? 0, blob: null });
      continue;
    }
    const candidate = resolveWithin(workspace.root, relative);
    const parent = await fs.realpath(path.dirname(candidate));
    const root = await fs.realpath(workspace.root);
    if (parent !== root && !parent.startsWith(`${root}${path.sep}`))
      throw new Error("Task artifact parent escapes the isolated workspace");
    const file = await fs.open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      if (!(await file.stat()).isFile()) throw new Error("Task artifact is not a regular file");
      bytes = await file.readFile();
    } finally { await file.close(); }
    changes.push({ path: key, previous_revision: originals.get(key) ?? 0, blob: await revisions.stage(bytes) });
  }
  return changes;
}
