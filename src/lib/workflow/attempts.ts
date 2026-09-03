import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical.js";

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
}).strict();
export type AttemptTransition = z.infer<typeof AttemptTransition>;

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
  const raw = await fs.readFile(path.join(workspaceDir, CLAIMS, `${key}.json`), "utf-8").catch(() => null);
  return raw === null ? null : Claim.parse(JSON.parse(raw));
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
  const raw = await fs.readFile(path.join(workspaceDir, JOURNAL, `${unitKey}.ndjson`), "utf-8").catch(() => "");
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
  const byInvocation = new Map<string, AttemptTransition>();
  for (const entry of await readJournal(workspaceDir, unitKey)) byInvocation.set(entry.invocation_id, entry);

  const resumable: AttemptTransition[] = [];
  const uncertain: AttemptTransition[] = [];
  for (const entry of byInvocation.values()) {
    if (entry.to === "committed" || entry.to === "reconciled") continue;
    if (entry.to === "dispatched" || entry.to === "uncertain" || entry.applied_effects.length > 0) {
      uncertain.push(entry);
      continue;
    }
    resumable.push(entry);
  }
  return { resumable, uncertain };
}
