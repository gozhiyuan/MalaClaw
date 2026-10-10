import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** An exclusive lock that is atomic to take, atomic to break, and safe to
 * release when someone else already has it.
 *
 * The lock is a DIRECTORY. `mkdir` either creates
 * it or fails with EEXIST, with no window in between, so the directory's
 * existence IS the claim. Everything else — who holds it, until when, whether
 * the holder is inside a critical section — is metadata written to a file
 * inside that directory, where it can be rewritten as often as needed without
 * ever putting the claim itself down.
 *
 * That separation is not cosmetic. The previous version made the lock a FILE
 * and renewed it by renaming the file aside, rewriting it, and linking it back.
 * For the length of that rename the canonical path did not exist, so a
 * contender's create succeeded and two processes held the lock — and the
 * renewal, having found the path taken on its way back, reported success
 * anyway. A renewal that can hand the lock to somebody else is worse than no
 * renewal at all, because the commit fence is built on it.
 *
 * The metadata file is named after the holder's token (`owner-<token>.json`).
 * A holder can therefore address its OWN record: if a successor has since taken
 * the lock, the holder's file is simply not there, and renewal reports the loss
 * instead of overwriting a stranger's claim. */

export type LockRecord = {
  holder: string;
  token: string;
  taken_at: string;
  expires_at: string;
  /** Set while the lock is fencing work that is actually running.
   *
   * A bare claim expires on its TTL like any other. A CRITICAL SECTION does not:
   * for as long as its holder is running, expiry is not evidence of anything,
   * because the holder may simply have been too busy to renew. */
  critical?: boolean;
  /** Who is actually holding it, so a contender can ask whether that process is
   * still alive rather than inferring death from a clock. */
  pid?: number;
  host?: string;
};

const HOST = os.hostname();
const OWNER_PREFIX = "owner-";
const OWNER_SUFFIX = ".json";

/** How long a lock directory may exist with no readable owner record before it
 * is treated as abandoned.
 *
 * The gap between creating the directory and describing itself is a couple of
 * file operations, so any real holder closes it in milliseconds. Only a process
 * that died inside that gap leaves the directory unexplained, and this is how
 * long everyone else waits before saying so. Generous on purpose: mistaking a
 * live holder for a dead one is the expensive error. */
const UNEXPLAINED_GRACE_MS = 10_000;

export class FileLockHeldError extends Error {
  constructor(readonly lockPath: string, readonly held: LockRecord | null) {
    super(`${lockPath} is held${held ? ` by ${held.holder} until ${held.expires_at}` : ""}`);
    this.name = "FileLockHeldError";
  }
}

/** Is the process that took this lock still running?
 *
 * `null` when the question cannot be answered here — a lock taken on another
 * machine, or one written before this field existed. The caller then has only
 * the TTL, which is the honest fallback rather than a reason to assume either
 * answer.
 *
 * This is what makes the critical section survive a TTL. Renewal alone cannot:
 * the renewing timer is an ordinary event-loop callback, and a commit that
 * copies a large workspace synchronously, or a machine under heavy load, can
 * starve it past the expiry it was supposed to push forward. A fence that opens
 * because its holder was too BUSY to say it was alive is the worst version of
 * the race it exists to prevent.
 *
 * It applies ONLY to a lock marked `critical`, which is to say one whose holder
 * is inside `withFileLock`. A bare claim nobody is renewing still expires on its
 * TTL, so liveness can never turn a forgotten lock into a permanent one. */
function holderAlive(record: LockRecord): boolean | null {
  if (record.critical !== true) return null;
  if (record.host !== HOST || typeof record.pid !== "number") return null;
  try {
    // Signal 0 performs the permission and existence checks without delivering
    // anything.
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists and belongs to someone else: alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type Held =
  /** One owner record, readable. */
  | { state: "held"; record: LockRecord }
  /** The directory exists but does not say who holds it: a holder that has not
   * finished describing itself, one that died in the gap, or two records where
   * there must be exactly one. Age decides which. */
  | { state: "unexplained"; since: number }
  | { state: "free" };

/** The owner record's filename inside the lock directory.
 *
 * Exposed so callers that inspect or plant a lock — diagnostics, tests — do not
 * have to hardcode the layout this module owns. */
export function ownerRecordName(token: string): string {
  return `${OWNER_PREFIX}${token}${OWNER_SUFFIX}`;
}

/** Who holds this lock, for inspection. `null` when it is free, or held by
 * someone who has not finished describing themselves. */
export async function readLockRecord(lockPath: string): Promise<LockRecord | null> {
  const held = await readHeld(lockPath);
  return held.state === "held" ? held.record : null;
}

async function readHeld(lockPath: string): Promise<Held> {
  const entries = await fs.readdir(lockPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (entries === null) return { state: "free" };
  const owners = entries.filter((entry) =>
    entry.startsWith(OWNER_PREFIX) && entry.endsWith(OWNER_SUFFIX));
  const unexplained = async (): Promise<Held> => {
    const stat = await fs.stat(lockPath).catch(() => null);
    return stat === null
      ? { state: "free" }
      : { state: "unexplained", since: stat.mtimeMs };
  };
  // More than one owner record is a lock nobody can reason about, so it is
  // never read as a valid claim — but it is not read as ABSENT either, or a
  // contender would walk straight past it.
  if (owners.length !== 1) return unexplained();
  const raw = await fs.readFile(path.join(lockPath, owners[0]!), "utf-8")
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (raw === null) return unexplained();
  try {
    const parsed = JSON.parse(raw) as Partial<LockRecord>;
    if (typeof parsed.token !== "string" || typeof parsed.expires_at !== "string") {
      return unexplained();
    }
    return { state: "held", record: parsed as LockRecord };
  } catch {
    return unexplained();
  }
}

/** Writes the owner record inside a directory we already hold.
 *
 * Staged and renamed WITHIN the lock directory, so the record is never visible
 * half-written and the directory — the claim itself — is never touched. */
async function writeOwner(lockPath: string, record: LockRecord): Promise<void> {
  const target = path.join(lockPath, `${OWNER_PREFIX}${record.token}${OWNER_SUFFIX}`);
  const staging = `${target}.staging`;
  await fs.writeFile(staging, JSON.stringify(record), "utf-8");
  await fs.rename(staging, target);
}

/** Remove only the observed owner's record, never move the canonical claim.
 * Moving a directory after inspecting it can move a successor's empty mkdir
 * claim instead. Its writer then publishes into a restored foreign directory,
 * producing two owner records and stranding every contender. Token-addressed
 * rename plus rmdir cannot remove a successor's nonempty directory. */
async function retireOwner(lockPath: string, token: string, staleOnly: boolean): Promise<void> {
  const owner = path.join(lockPath, ownerRecordName(token));
  const aside = `${lockPath}.retired-${crypto.randomUUID()}`;
  try {
    await fs.rename(owner, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const record = JSON.parse(await fs.readFile(aside, "utf8")) as LockRecord;
    if (staleOnly && (Date.parse(record.expires_at) > Date.now() || holderAlive(record) === true)) {
      // A renewal won the race. Restore without overwriting a newer record.
      await fs.link(aside, owner).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST" && error.code !== "ENOENT") throw error;
      });
      return;
    }
    await fs.rmdir(lockPath).catch((error: NodeJS.ErrnoException) => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
    });
  } finally {
    await fs.rm(aside, { force: true });
  }
}

export type AcquireLockOptions = {
  /** Written into the record so an operator can see who holds it. */
  holder: string;
  ttlMs: number;
  /** How long to wait for a live holder before giving up. */
  waitMs?: number;
  /** Mark the record as fencing work that is running. `withFileLock` sets it;
   * a caller taking a bare claim should not. */
  critical?: boolean;
  now?: number;
};

export type HeldLock = { path: string; token: string };

/** Takes the lock, or throws `FileLockHeldError` if a live holder keeps it for
 * longer than `waitMs`. */
export async function acquireFileLock(
  lockPath: string, opts: AcquireLockOptions,
): Promise<HeldLock> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = (opts.now ?? Date.now()) + (opts.waitMs ?? 10_000);
  // Identity belongs to this acquisition, not one polling iteration. A stale
  // reclaimer can briefly move and restore our claim during confirmation.
  const token = crypto.randomUUID();
  for (;;) {
    try {
      // The claim. Atomic, with no window in which the lock exists but is
      // unowned by anyone.
      await fs.mkdir(lockPath);
      const now = Date.now();
      await writeOwner(lockPath, {
        holder: opts.holder,
        token,
        taken_at: new Date(now).toISOString(),
        expires_at: new Date(now + opts.ttlMs).toISOString(),
        ...(opts.critical === true ? { critical: true } : {}),
        pid: process.pid,
        host: HOST,
      });
      // A stale contender may have inspected the previous owner just before
      // our mkdir. Confirm that the canonical path still names this claim;
      // otherwise the contender moved this directory aside while we were
      // writing its record and must either restore it or discard it.
      if ((await readLockRecord(lockPath))?.token === token) {
        return { path: lockPath, token };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const held = await readHeld(lockPath);
    if (held.state === "free") continue;
    const stale = held.state === "unexplained"
      ? Date.now() - held.since >= UNEXPLAINED_GRACE_MS
      : Date.parse(held.record.expires_at) <= Date.now() && holderAlive(held.record) !== true;
    const record = held.state === "held" ? held.record : null;
    // Our initial confirmation can race a stale contender restoring the claim
    // it briefly moved aside. Once it is canonical again, this token is a
    // valid acquisition rather than somebody else's live holder.
    if (record?.token === token) return { path: lockPath, token };
    if (stale) {
      // The first stale observation is advisory. Re-read immediately before
      // moving the directory so an acquisition that completed in the interim
      // cannot be displaced on the strength of an obsolete record.
      const latest = await readHeld(lockPath);
      const stillStale = latest.state === "unexplained"
        ? Date.now() - latest.since >= UNEXPLAINED_GRACE_MS
        : latest.state === "held"
          && Date.parse(latest.record.expires_at) <= Date.now()
          && holderAlive(latest.record) !== true;
      if (stillStale) {
        if (latest.state === "held") await retireOwner(lockPath, latest.record.token, true);
        else await fs.rmdir(lockPath).catch((error: NodeJS.ErrnoException) => {
          // Only an empty abandoned claim may be removed without identity.
          if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
        });
      }
      // The deadline binds here too. A lock that keeps looking stale and keeps
      // turning out live on inspection would otherwise spin this loop forever,
      // never reaching the check below that gives up.
      if (Date.now() >= deadline) throw new FileLockHeldError(lockPath, record);
      continue;
    }
    if (Date.now() >= deadline) throw new FileLockHeldError(lockPath, record);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Releases a lock only if it is still the one we took.
 *
 * Only this token's record is retired. The directory disappears only when
 * empty; a successor's owner record is never moved or removed. */
export async function releaseFileLock(lock: HeldLock): Promise<void> {
  await retireOwner(lock.path, lock.token, false);
}

/** Extends a held lock's expiry, WITHOUT letting go of it.
 *
 * The whole point of the directory design: this rewrites one file inside the
 * lock and never touches the lock itself, so there is no instant at which the
 * claim is absent. The previous file-based version renamed the lock aside to
 * rewrite it, and a contender that arrived in that gap took it — while the
 * renewal still reported success.
 *
 * Our own record is addressed by token, so a successor's claim is impossible to
 * overwrite by accident: if the lock has changed hands, our file is gone and
 * this reports the loss.
 *
 * Returns false when the lock is no longer ours, which the caller must treat as
 * losing the critical section rather than as a transient failure. */
export async function renewFileLock(lock: HeldLock, ttlMs: number): Promise<boolean> {
  const owner = path.join(lock.path, `${OWNER_PREFIX}${lock.token}${OWNER_SUFFIX}`);
  const raw = await fs.readFile(owner, "utf-8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (raw === null) return false;
  let current: LockRecord;
  try {
    current = JSON.parse(raw) as LockRecord;
  } catch {
    return false;
  }
  if (current.token !== lock.token) return false;
  await writeOwner(lock.path, {
    ...current, expires_at: new Date(Date.now() + ttlMs).toISOString(),
  });
  return true;
}

/** Runs `fn` holding the lock, and releases it whatever happens.
 *
 * Everything that reads-then-writes the guarded state must go through this, or
 * the read and the write are not one decision and two callers can both act on
 * the same observation. */
export async function withFileLock<T>(
  lockPath: string, opts: AcquireLockOptions, fn: (lock: HeldLock) => Promise<T>,
): Promise<T> {
  const lock = await acquireFileLock(lockPath, { ...opts, critical: true });
  // Renewed while held, so the critical section is bounded by the WORK rather
  // than by a fixed TTL. A commit that copies a large workspace can outlast any
  // interval chosen in advance. The TTL still bounds a crash: a dead holder
  // stops renewing, and `critical` liveness stops answering for it.
  const timer = setInterval(() => {
    void renewFileLock(lock, opts.ttlMs).catch(() => undefined);
  }, Math.max(200, Math.floor(opts.ttlMs / 4)));
  if (typeof timer.unref === "function") timer.unref();
  try {
    return await fn(lock);
  } finally {
    clearInterval(timer);
    await releaseFileLock(lock);
  }
}
