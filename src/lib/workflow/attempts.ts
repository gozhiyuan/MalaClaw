import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical.js";

/** True only for "this path does not exist". A permission or I/O failure means
 * we could not look, and treating that as absence turns an inaccessible
 * journal into "never attempted". */
function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

const ObservationBindingSchema = z.object({
  metric: z.string().min(1),
  scope_key: z.string(),
  record_id: z.string().min(1).nullable(),
}).strict();

const JOURNAL = path.join(".malaclaw", "attempts");
const CLAIMS = path.join(".malaclaw", "claims");

export const AttemptState = z.enum([
  "prepared", "dispatched", "applied", "measured", "committed",
  "interrupted", "failed", "cancelled", "uncertain", "reconciled",
]);
export type AttemptState = z.infer<typeof AttemptState>;

export const AttemptTransition = z.object({
  invocation_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  unit_key: z.string().min(1),
  to: AttemptState,
  at: z.string().datetime(),
  intended_effects: z.array(z.string().min(1)).default([]),
  applied_effects: z.array(z.string().min(1)).default([]),
  detail: z.string().max(2_000).optional(),
  /** On `applied`: digest of the accepted post-commit snapshot — every file
   * the attempt read and every effect it committed, as committed. Continuing
   * the attempt is valid only while this still describes the workspace. */
  accepted_digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** Which PROCESS wrote this transition.
   *
   * Recovery is about what another process left behind: an entry this run
   * wrote itself is history it already knows. An absent runner id is treated
   * as foreign, because a journal written before the field existed came from
   * a process this one cannot vouch for. */
  runner_id: z.string().min(1).optional(),
  /** The exact observation records this attempt is judged against. Recorded so
   * a later reader sees the measurements the decision actually used, not
   * whatever the store holds when they look. */
  observation_bindings: z.object({
    before: z.array(ObservationBindingSchema).default([]),
    after: z.array(ObservationBindingSchema).default([]),
  }).strict().optional(),
}).strict();
export type AttemptTransition = z.infer<typeof AttemptTransition>;

/** Identity of this process's engine. Allocated once per process, so two runs
 * in one process share it and two processes never do. */
export const RUNNER_ID = crypto.randomUUID();

export const Claim = z.object({
  idempotency_key: z.string().min(1),
  invocation_id: z.string().min(1),
  claimed_at: z.string().datetime(),
}).strict();
export type Claim = z.infer<typeof Claim>;

export function idempotencyKey(
  unitKey: string, objective: string, strategy: string, inputDigest: string,
): string {
  return crypto.createHash("sha256")
    .update(canonicalJson([unitKey, objective, strategy, inputDigest])).digest("hex");
}

/** An exclusive, durable claim consulted BEFORE any external call. A key that
 * is only computed prevents nothing; this is what stops a resumed run from
 * re-issuing a paid provider request. */
export async function claimIdempotencyKey(
  workspaceDir: string, key: string, invocationId: string,
): Promise<"claimed" | "already_claimed"> {
  const dir = path.join(workspaceDir, CLAIMS);
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, `${key}.json`);
  const body = `${canonicalJson(Claim.parse({
    idempotency_key: key, invocation_id: invocationId, claimed_at: new Date().toISOString(),
  }))}\n`;
  try {
    const handle = await fs.open(target, "wx");
    try { await handle.writeFile(body, "utf-8"); } finally { await handle.close(); }
    return "claimed";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // The same invocation re-claiming after a crash is resuming its own work,
    // not competing for someone else's.
    const existing = Claim.parse(JSON.parse(await fs.readFile(target, "utf-8")));
    return existing.invocation_id === invocationId ? "claimed" : "already_claimed";
  }
}

export async function lookupClaim(workspaceDir: string, key: string): Promise<Claim | null> {
  const file = path.join(workspaceDir, CLAIMS, `${key}.json`);
  try {
    return Claim.parse(JSON.parse(await fs.readFile(file, "utf-8")));
  } catch (error) {
    // An unreadable claim must never read as unclaimed: that is what lets a
    // resumed run re-issue a paid provider call.
    if (isMissing(error)) return null;
    throw new Error(`cannot read the idempotency claim ${file}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
}

/** Append-only. One file per unit, one line per transition: overwriting a file
 * per invocation loses the history reconciliation needs. */
export async function appendTransition(workspaceDir: string, transition: AttemptTransition): Promise<void> {
  const parsed = AttemptTransition.parse(transition);
  const target = path.join(workspaceDir, JOURNAL, `${parsed.unit_key}.ndjson`);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.appendFile(target, `${canonicalJson(parsed)}\n`, "utf-8");
}

export async function readJournal(workspaceDir: string, unitKey: string): Promise<AttemptTransition[]> {
  const file = path.join(workspaceDir, JOURNAL, `${unitKey}.ndjson`);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf-8");
  } catch (error) {
    // No journal means no attempt. An unreadable journal means we do not know,
    // and reporting that as "never attempted" is how a resumed run redoes work
    // whose effects already landed.
    if (isMissing(error)) return [];
    throw new Error(`cannot read the attempt journal ${file}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  return raw.split("\n").filter(Boolean).map((line, index) => {
    const parsed = AttemptTransition.safeParse(JSON.parse(line));
    if (!parsed.success) throw new Error(`malformed attempt journal entry at ${unitKey}.ndjson:${index + 1}`);
    return parsed.data;
  });
}

export async function currentState(
  workspaceDir: string, unitKey: string, invocationId: string,
): Promise<AttemptTransition | null> {
  const entries = (await readJournal(workspaceDir, unitKey))
    .filter((entry) => entry.invocation_id === invocationId);
  return entries.length === 0 ? null : entries[entries.length - 1]!;
}

/** Conservative by construction. An attempt that reached `dispatched` may or
 * may not have landed its effects, and no local state can tell us which.
 * Replaying risks a duplicate provider call, a duplicate paid render, or a
 * second release, so it is reported uncertain and requires reconciliation.
 *
 * The guarantee is at-least-once with idempotent effects. Exactly-once across
 * a provider boundary is not achievable and is not claimed. */
export async function reconcile(
  workspaceDir: string, unitKey: string,
): Promise<{ resumable: AttemptTransition[]; uncertain: AttemptTransition[] }> {
  return summarizeAttemptJournal(await readJournal(workspaceDir, unitKey));
}

/** Pure projection of one captured journal. Recovery must not classify one
 * read and choose an invocation from another, potentially newer read. */
export function summarizeAttemptJournal(
  entries: readonly AttemptTransition[],
): { resumable: AttemptTransition[]; uncertain: AttemptTransition[] } {
  const byInvocation = new Map<string, AttemptTransition>();
  // Whether an invocation EVER applied effects, not merely whether its last
  // entry says so. Effects are recorded on the `applied` transition; reading
  // only the final entry, an attempt that applied its effects and then failed
  // looked like one that had done nothing, and recovery offered to replay it
  // from scratch on top of bytes already on disk.
  const everApplied = new Set<string>();
  for (const entry of entries) {
    byInvocation.set(entry.invocation_id, entry);
    if (entry.to === "applied" || entry.applied_effects.length > 0) everApplied.add(entry.invocation_id);
  }

  const resumable: AttemptTransition[] = [];
  const uncertain: AttemptTransition[] = [];
  for (const entry of byInvocation.values()) {
    if (entry.to === "committed" || entry.to === "reconciled") continue;
    if (entry.to === "dispatched" || entry.to === "uncertain"
      || entry.applied_effects.length > 0 || everApplied.has(entry.invocation_id)) {
      uncertain.push(entry);
      continue;
    }
    resumable.push(entry);
  }
  return { resumable, uncertain };
}
