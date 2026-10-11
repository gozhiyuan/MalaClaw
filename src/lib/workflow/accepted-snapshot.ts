import nodeCrypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { matchesEnvelope } from "../schema.js";
import { listWorkspaceFiles } from "./task-workspace.js";

/** The accepted post-commit snapshot of an attempt: every file it read
 * (declared reads and inputs, inside its own directories too) and every effect
 * it committed, with an absent file part of the identity. Continuing the
 * attempt is valid only while this still matches: a deleted or altered output,
 * or any changed dependency, means the accepted result no longer exists.
 *
 * One definition for the transaction that records it, startup recovery that
 * records it for a commit it finishes, and the continuation that checks it. */
export async function acceptedSnapshotDigest(
  root: string, readPatterns: readonly string[], applied: readonly string[],
): Promise<string> {
  const files = new Set((await listWorkspaceFiles(root)).filter((rel) => readPatterns.some((pattern) => matchesEnvelope(pattern, rel))));
  for (const rel of applied) files.add(rel);
  const hash = nodeCrypto.createHash("sha256");
  for (const rel of [...files].sort()) {
    hash.update(`${rel}\0`);
    hash.update(await fs.readFile(path.join(root, rel)).catch(() => Buffer.from("\0absent")));
    hash.update("\0");
  }
  return hash.digest("hex");
}
