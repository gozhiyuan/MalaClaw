import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical.js";
import type { AttemptTransition } from "./attempts.js";

/** True only for "this path does not exist". A permission or I/O failure means
 * we could not look, and treating that as absence turns an inaccessible
 * journal into "never attempted". */
function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

const LEASES = path.join(".malaclaw", "leases");

export const Lease = z.object({
  unit_key: z.string().min(1),
  lease_owner: z.string().min(1),
  lease_expires_at: z.string().datetime(),
  /** Monotonic per attempt. The engine compares it rather than trusting a
   * renewal to mean progress: a worker looping forever renews happily. */
  progress_sequence: z.number().int().nonnegative().default(0),
  renewals_without_progress: z.number().int().nonnegative().default(0),
  last_progress_at: z.string().datetime(),
}).strict();
export type Lease = z.infer<typeof Lease>;

export type StallPolicy = { stalled_renewals: number; stalled_ms: number };

export type AttemptHealth =
  | "running_progressing" | "running_stalled" | "worker_lost"
  | "provider_uncertain" | "requires_reconciliation";

const leasePath = (workspaceDir: string, unitKey: string) =>
  path.join(workspaceDir, LEASES, `${unitKey}.json`);

async function writeLease(workspaceDir: string, lease: Lease): Promise<void> {
  const target = leasePath(workspaceDir, lease.unit_key);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}`;
  await fs.writeFile(temporary, `${canonicalJson(Lease.parse(lease))}\n`, "utf-8");
  await fs.rename(temporary, target);
}

export async function readLease(workspaceDir: string, unitKey: string): Promise<Lease | null> {
  const file = leasePath(workspaceDir, unitKey);
  try {
    return Lease.parse(JSON.parse(await fs.readFile(file, "utf-8")));
  } catch (error) {
    // An unreadable lease read as absent lets a second worker acquire a unit
    // someone else is holding.
    if (isMissing(error)) return null;
    throw new Error(`cannot read the lease ${file}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
}

export async function acquireLease(
  workspaceDir: string, unitKey: string, owner: string, ttlMs: number, now: number,
): Promise<"acquired" | "held_by_other"> {
  const held = await readLease(workspaceDir, unitKey);
  // A live lease held by someone else is the only refusal. An expired one is
  // available, and the same owner reacquiring is resuming its own attempt.
  if (held && held.lease_owner !== owner && Date.parse(held.lease_expires_at) > now) {
    return "held_by_other";
  }
  await writeLease(workspaceDir, Lease.parse({
    unit_key: unitKey, lease_owner: owner,
    lease_expires_at: new Date(now + ttlMs).toISOString(),
    progress_sequence: held?.lease_owner === owner ? held.progress_sequence : 0,
    renewals_without_progress: 0,
    last_progress_at: new Date(now).toISOString(),
  }));
  return "acquired";
}

export async function renewLease(
  workspaceDir: string, unitKey: string, owner: string,
  progressSequence: number, ttlMs: number, now: number,
): Promise<Lease> {
  const held = await readLease(workspaceDir, unitKey);
  if (!held) throw new Error(`no lease to renew for ${unitKey}`);
  // Renewal by a non-owner would let a second worker extend an attempt it does
  // not hold, which is how two workers end up believing they own one unit.
  if (held.lease_owner !== owner) {
    throw new Error(`lease for ${unitKey} is owned by ${held.lease_owner}, not ${owner}`);
  }
  const advanced = progressSequence > held.progress_sequence;
  const lease = Lease.parse({
    unit_key: unitKey, lease_owner: owner,
    lease_expires_at: new Date(now + ttlMs).toISOString(),
    progress_sequence: Math.max(progressSequence, held.progress_sequence),
    renewals_without_progress: advanced ? 0 : held.renewals_without_progress + 1,
    last_progress_at: advanced ? new Date(now).toISOString() : held.last_progress_at,
  });
  await writeLease(workspaceDir, lease);
  return lease;
}

export async function releaseLease(workspaceDir: string, unitKey: string, owner: string): Promise<void> {
  const held = await readLease(workspaceDir, unitKey);
  if (held && held.lease_owner !== owner) {
    throw new Error(`lease for ${unitKey} is owned by ${held.lease_owner}, not ${owner}`);
  }
  await fs.rm(leasePath(workspaceDir, unitKey), { force: true });
}

/** A wall-clock timeout is a poor definition of failure: a legitimate long
 * retrieval and a dead worker look identical to it. Only lease expiry
 * terminates an attempt; elapsed time can at most mark it stalled, which
 * triggers diagnosis. */
export function classifyHealth(
  lease: Lease, attempt: AttemptTransition, now: number, policy: StallPolicy,
): AttemptHealth {
  if (Date.parse(lease.lease_expires_at) > now) {
    const sinceProgress = now - Date.parse(lease.last_progress_at);
    return lease.renewals_without_progress >= policy.stalled_renewals || sinceProgress >= policy.stalled_ms
      ? "running_stalled" : "running_progressing";
  }
  // Past expiry the question is what the attempt already did, not how long it
  // took. Effects that landed must be reconciled before anything else runs.
  if (attempt.applied_effects.length > 0) return "requires_reconciliation";
  if (attempt.to === "dispatched" || attempt.to === "uncertain") return "provider_uncertain";
  return "worker_lost";
}
