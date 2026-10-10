import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { constants } from "node:fs";
import { z } from "zod";
import { matchesEnvelope } from "../schema.js";
import { canonicalJson } from "./canonical.js";
import { resolveWithin } from "./safe-paths.js";
import { listWorkspaceFiles } from "./task-workspace.js";
import { ArtifactPath } from "./artifact-paths.js";

const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const body = z.object({ version: z.literal(1),
  patterns: z.array(ArtifactPath.refine(value => !value.includes("{{"))),
  hashes: z.record(hash.nullable()),
}).strict();
const digest = (value: unknown) => crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
export const ReviewSnapshot = body.extend({ digest: z.string().regex(/^[a-f0-9]{64}$/) }).superRefine((snapshot, ctx) => {
  const { digest: supplied, ...value } = snapshot;
  if (digest(value) !== supplied) ctx.addIssue({ code: "custom", message: "Review snapshot digest mismatch" });
  if (canonicalJson(snapshot.patterns) !== canonicalJson([...new Set(snapshot.patterns)].sort()))
    ctx.addIssue({ code: "custom", message: "Review patterns must be sorted and unique" });
  for (const name of Object.keys(snapshot.hashes))
    if (!ArtifactPath.safeParse(name).success || !snapshot.patterns.some(pattern => matchesEnvelope(pattern, name)))
      ctx.addIssue({ code: "custom", message: "Review snapshot contains an undeclared artifact" });
  for (const pattern of snapshot.patterns)
    if (!pattern.includes("*") && !Object.hasOwn(snapshot.hashes, pattern))
      ctx.addIssue({ code: "custom", message: "Review snapshot omits a concrete artifact" });
});
export type ReviewSnapshot = z.infer<typeof ReviewSnapshot>;

/** Bind the queued question to its displayed bytes and glob membership.
 * Missing concrete artifacts are recorded as absent, not silently ignored. */
export async function captureReviewSnapshot(workspaceDir: string, artifacts: readonly string[]): Promise<ReviewSnapshot> {
  const patterns = [...new Set(artifacts)].sort();
  for (const pattern of patterns) {
    if (!ArtifactPath.safeParse(pattern).success || pattern.includes("{{"))
      throw new Error(`Cannot bind unsafe or unresolved review artifact: ${pattern}`);
  }
  const globs = patterns.filter(pattern => pattern.includes("*"));
  const names = new Set(patterns.filter(pattern => !pattern.includes("*")));
  if (globs.length) for (const name of await listWorkspaceFiles(workspaceDir))
    if (globs.some(pattern => matchesEnvelope(pattern, name))) names.add(name);
  const hashes: Record<string, string | null> = {};
  for (const name of [...names].sort()) {
    try {
      const target = resolveWithin(workspaceDir, name);
      const stat = await fs.lstat(target);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Review artifact is not a regular file: ${name}`);
      const base = await fs.realpath(workspaceDir);
      const real = await fs.realpath(target);
      if (!real.startsWith(`${base}${path.sep}`)) throw new Error(`Review artifact escapes workspace: ${name}`);
      const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let bytes: Buffer;
      try {
        if (!(await handle.stat()).isFile()) throw new Error(`Review artifact is not a regular file: ${name}`);
        bytes = await handle.readFile();
      } finally { await handle.close(); }
      hashes[name] = `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hashes[name] = null;
    }
  }
  const value = body.parse({ version: 1, patterns, hashes });
  return ReviewSnapshot.parse({ ...value, digest: digest(value) });
}

export async function assertReviewSnapshotCurrent(workspaceDir: string, input: ReviewSnapshot): Promise<void> {
  const snapshot = ReviewSnapshot.parse(input);
  if ((await captureReviewSnapshot(workspaceDir, snapshot.patterns)).digest !== snapshot.digest)
    throw new Error("Review artifacts changed since the question was queued; reopen the review stage and review the new revision");
}
