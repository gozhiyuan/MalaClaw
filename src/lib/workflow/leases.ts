import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { withFileLock } from "./file-lock.js";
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
  /** Monotonic across takeovers. A holder presenting an older generation has
   * been superseded, whatever its own clock believes. */
  generation: z.number().int().positive(),
  /** The fencing token. Every operation that could still land an effect —
   * renewal, release, commit — must present it, so a slow worker cannot act
   * after its lease was taken. */
  token: z.string().min(1),
  lease_expires_at: z.string().datetime(),
  /** The attempt this lease is held FOR.
   *
   * Recovery asks "is the attempt that left these effects still running?", and
   * a lease naming only `unitKey@pid` cannot answer it: the owner string and an
   * invocation id are different kinds of name, and comparing them can only ever
   * be false. Recorded here so the question has an answer. */
  invocation_id: z.string().min(1).optional(),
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

export type AcquireResult = { status: "acquired" | "held_by_other"; lease?: Lease };

/** How long an acquisition lock may be held before it is presumed abandoned.
 *
 * Generous relative to the work it guards — reading one small file and writing
 * another — so a merely slow filesystem is never mistaken for a dead process,
 * and short enough that a crash does not wedge a unit for the life of the
 * workspace. */
const LOCK_TTL_MS = 30_000;
/** How long a lease DECISION waits for its turn.
 *
 * Generous on purpose, and unrelated to how long a lease itself lasts. The
 * section this guards is tiny — read one small file, write one small file — so
 * waiting is never waiting on work, only on a queue. What makes the queue long
 * is contention and a busy machine, and giving up there turns "someone else is
 * deciding right now" into a hard failure for a caller that would have got its
 * answer a moment later. */
const LOCK_WAIT_MS = 60_000;


/** Exclusive by construction.
 *
 * Temp-and-rename is atomic REPLACEMENT, not atomic acquisition: two callers
 * can both observe an absent or expired lease and both rename their successor,
 * and the second silently wins. The decision is made while holding an exclusive
 * create on a per-unit lock file, so exactly one caller can make it. */
export async function acquireLease(
  workspaceDir: string, unitKey: string, owner: string, ttlMs: number, now: number,
  invocationId?: string,
): Promise<AcquireResult> {
  return withLeaseLock(workspaceDir, unitKey, async () => {
    const held = await readLease(workspaceDir, unitKey);
    // A LIVE lease is only available to the attempt that already holds it.
    //
    // The owner is `unitKey@pid`, which is the same string for every attempt a
    // process makes on a unit — so "the same owner is resuming" let a second,
    // different invocation take a lease still held by a live first one, and two
    // attempts then ran against one unit with the fence believing all was well.
    // Resuming means the SAME invocation; anything else must wait or reconcile.
    if (held && Date.parse(held.lease_expires_at) > now) {
      const resuming = held.lease_owner === owner
        && held.invocation_id !== undefined
        && invocationId !== undefined
        && held.invocation_id === invocationId;
      if (!resuming) return { status: "held_by_other" as const };
    }
    const lease = Lease.parse({
      unit_key: unitKey, lease_owner: owner,
      generation: (held?.generation ?? 0) + 1,
      token: crypto.randomUUID(),
      lease_expires_at: new Date(now + ttlMs).toISOString(),
      ...(invocationId === undefined ? {} : { invocation_id: invocationId }),
      progress_sequence: held?.lease_owner === owner ? held.progress_sequence : 0,
      renewals_without_progress: 0,
      last_progress_at: new Date(now).toISOString(),
    });
    await writeLease(workspaceDir, lease);
    return { status: "acquired" as const, lease };
  });
}

/** The one lock every lease decision is made under.
 *
 * Acquire, renew, release and the pre-commit check all read the lease and then
 * act on what they read. Done outside a lock those are two operations, and a
 * takeover landing between them is exactly the fencing failure the lease
 * exists to prevent: a stale renewal extending a lease it no longer owns, a
 * stale release deleting its successor's. */
async function withLeaseLock<T>(
  workspaceDir: string, unitKey: string, fn: () => Promise<T>,
): Promise<T> {
  return withFileLock(`${leasePath(workspaceDir, unitKey)}.lock`, {
    holder: `${unitKey}@${process.pid}`,
    ttlMs: LOCK_TTL_MS,
    waitMs: LOCK_WAIT_MS,
  }, fn);
}

/** Confirms the caller still holds the lease it thinks it does.
 *
 * Called before anything that could still land an effect. Without it a slow
 * worker commits after takeover, and two attempts write the same unit. */
export async function assertLeaseHeld(
  workspaceDir: string, unitKey: string, token: string,
): Promise<void> {
  await withLeaseLock(workspaceDir, unitKey, () => assertHeldUnderLock(workspaceDir, unitKey, token));
}

/** The same check, for a caller that already holds the lease lock and is about
 * to write an effect under it. Checking and then committing outside the lock
 * leaves a window in which a takeover lands between the two. */
export async function withLeaseFence<T>(
  workspaceDir: string, unitKey: string, token: string, fn: () => Promise<T>,
): Promise<T> {
  return withLeaseLock(workspaceDir, unitKey, async () => {
    await assertHeldUnderLock(workspaceDir, unitKey, token);
    return fn();
  });
}

async function assertHeldUnderLock(
  workspaceDir: string, unitKey: string, token: string,
): Promise<void> {
  const held = await readLease(workspaceDir, unitKey);
  if (!held) throw new Error(`no lease is held for ${unitKey}; this attempt has been superseded`);
  if (held.token !== token) {
    throw new Error(
      `the lease for ${unitKey} is at generation ${held.generation} with a different token; ` +
      `this attempt has been superseded and must not commit`);
  }
}

export async function renewLease(
  workspaceDir: string, unitKey: string, token: string,
  progressSequence: number, ttlMs: number, now: number,
): Promise<Lease> {
  return withLeaseLock(workspaceDir, unitKey, () =>
    renewUnderLock(workspaceDir, unitKey, token, progressSequence, ttlMs, now));
}

async function renewUnderLock(
  workspaceDir: string, unitKey: string, token: string,
  progressSequence: number, ttlMs: number, now: number,
): Promise<Lease> {
  const held = await readLease(workspaceDir, unitKey);
  if (!held) throw new Error(`no lease to renew for ${unitKey}`);
  // A stale token means the lease was taken. Renewing on it would let a
  // superseded worker extend an attempt it no longer owns.
  if (held.token !== token) {
    throw new Error(`stale lease token for ${unitKey}; the lease is at generation ${held.generation}`);
  }
  const advanced = progressSequence > held.progress_sequence;
  const lease = Lease.parse({
    ...held,
    lease_expires_at: new Date(now + ttlMs).toISOString(),
    progress_sequence: Math.max(progressSequence, held.progress_sequence),
    renewals_without_progress: advanced ? 0 : held.renewals_without_progress + 1,
    last_progress_at: advanced ? new Date(now).toISOString() : held.last_progress_at,
  });
  await writeLease(workspaceDir, lease);
  return lease;
}

/** Renews on an interval so a runtime that emits no events does not lose its
 * lease for being quiet. Liveness of the supervising process is the weakest
 * honest signal, and it is better than treating silence as death. */
export function startHeartbeat(
  workspaceDir: string, unitKey: string, token: string, intervalMs: number, ttlMs = intervalMs * 4,
): () => void {
  const timer = setInterval(() => {
    void (async () => {
      const held = await readLease(workspaceDir, unitKey).catch(() => null);
      if (!held || held.token !== token) { clearInterval(timer); return; }
      await renewLease(workspaceDir, unitKey, token, held.progress_sequence, ttlMs, Date.now()).catch(() => {
        clearInterval(timer);
      });
    })();
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}

export async function releaseLease(workspaceDir: string, unitKey: string, token: string): Promise<void> {
  await withLeaseLock(workspaceDir, unitKey, async () => {
    const held = await readLease(workspaceDir, unitKey);
    // Token only. An owner-name overload would be a second way to release a
    // lease, which is exactly how a superseded owner keeps releasing someone
    // else's. Read and delete are one decision here, so a takeover cannot land
    // between them and have its lease deleted by the owner it replaced.
    if (held && held.token !== token) {
      throw new Error(`stale lease token for ${unitKey}; the lease is at generation ${held.generation}`);
    }
    await fs.rm(leasePath(workspaceDir, unitKey), { force: true });
  });
}

/** Distinct from the runtime's `timeoutMs`, which is an explicitly configured
 * HARD KILL: a unit exceeding a declared timeout is terminated by policy,
 * because someone stated that bound. What follows is about a timeout nobody
 * declared.
 *
 * A wall-clock timeout is a poor definition of failure: a legitimate long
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
