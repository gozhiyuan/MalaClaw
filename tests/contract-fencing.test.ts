import { describe, it, expect, afterEach, vi } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  acquireLease, readLease, releaseLease, renewLease, assertLeaseHeld,
} from "../src/lib/workflow/leases.js";
import {
  acquireFileLock, releaseFileLock, renewFileLock, withFileLock, FileLockHeldError,
  readLockRecord, ownerRecordName,
} from "../src/lib/workflow/file-lock.js";

/** Plants a lock the way a crashed or foreign holder would leave one. The lock
 * is a directory whose owner record names the token; nothing else is needed to
 * make it look real. */
async function plantLock(lockPath: string, record: Record<string, unknown>): Promise<void> {
  await fs.mkdir(lockPath, { recursive: true });
  await fs.writeFile(
    path.join(lockPath, ownerRecordName(record.token as string)),
    JSON.stringify(record), "utf-8");
}

const run = promisify(execFile);

/** Fencing under contention.
 *
 * A lease is only a fence if every decision about it — take, renew, release,
 * and the check immediately before an effect lands — is made where nothing can
 * change it in between. Each of these tests forces the interleaving that the
 * unguarded version lost. */

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-fence-"));
  dirs.push(dir);
  return dir;
}

describe("lease fencing", () => {
  it("gives the lease to exactly one of many simultaneous contenders", async () => {
    const dir = await workspace();
    const now = Date.now();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        acquireLease(dir, "unit", `worker-${index}`, 60_000, now).catch(() => ({ status: "held_by_other" as const }))));
    // Exclusive by construction: an unguarded acquire let several contenders
    // each observe an absent lease and each write their own successor.
    expect(results.filter((result) => result.status === "acquired")).toHaveLength(1);
    const held = await readLease(dir, "unit");
    expect(held?.generation).toBe(1);
  }, 60_000);

  it("refuses a renewal from an owner that has been taken over", async () => {
    const dir = await workspace();
    const first = await acquireLease(dir, "unit", "worker-a", 1, Date.now() - 10);
    expect(first.status).toBe("acquired");
    const second = await acquireLease(dir, "unit", "worker-b", 60_000, Date.now());
    expect(second.status).toBe("acquired");
    // A stale renewal that succeeded would extend a lease its owner no longer
    // holds, and the successor would then be evicted by a worker that is gone.
    await expect(renewLease(dir, "unit", first.lease!.token, 1, 60_000, Date.now()))
      .rejects.toThrow(/stale lease token/);
    expect((await readLease(dir, "unit"))?.token).toBe(second.lease!.token);
  }, 60_000);

  it("does not let a superseded owner delete its successor's lease", async () => {
    const dir = await workspace();
    const first = await acquireLease(dir, "unit", "worker-a", 1, Date.now() - 10);
    const second = await acquireLease(dir, "unit", "worker-b", 60_000, Date.now());
    await expect(releaseLease(dir, "unit", first.lease!.token)).rejects.toThrow(/stale lease token/);
    // The successor still holds it. A release that unlinked the name would have
    // dropped a live lease and let a third worker take the unit.
    expect((await readLease(dir, "unit"))?.token).toBe(second.lease!.token);
  }, 60_000);

  it("refuses the pre-commit check after a takeover", async () => {
    const dir = await workspace();
    const first = await acquireLease(dir, "unit", "worker-a", 1, Date.now() - 10);
    await acquireLease(dir, "unit", "worker-b", 60_000, Date.now());
    await expect(assertLeaseHeld(dir, "unit", first.lease!.token))
      .rejects.toThrow(/superseded/);
  }, 60_000);

  it("refuses a second invocation the same process makes while the first is live", async () => {
    // The reproduction: both attempts present the same `unit@pid` owner and
    // different invocation ids, and both were granted the lease. "The same
    // owner is resuming" is true of every attempt a process makes on a unit;
    // resuming means the same ATTEMPT.
    const dir = await workspace();
    const now = Date.now();
    const first = await acquireLease(dir, "unit", "unit@1234", 60_000, now, "inv-a");
    const second = await acquireLease(dir, "unit", "unit@1234", 60_000, now, "inv-b");
    expect(first.status).toBe("acquired");
    expect(second.status).toBe("held_by_other");
    expect((await readLease(dir, "unit"))?.invocation_id).toBe("inv-a");
  }, 60_000);

  it("still lets the SAME attempt resume its own live lease", async () => {
    // A crash-resume re-enters with the invocation it already holds, and must
    // not be told the unit is taken by itself.
    const dir = await workspace();
    const now = Date.now();
    await acquireLease(dir, "unit", "unit@1234", 60_000, now, "inv-a");
    const again = await acquireLease(dir, "unit", "unit@1234", 60_000, now, "inv-a");
    expect(again.status).toBe("acquired");
  }, 60_000);
});

describe("the lock primitive itself", () => {
  it("recognizes its own claim after temporarily unreadable confirmation", async () => {
    const dir = await workspace();
    const lockPath = path.join(dir, "confirmation.lock");
    const readdir = fs.readdir.bind(fs);
    let hiddenReads = 0;
    // A reclaimer can temporarily hide a newly written owner during the first
    // confirmation and inspection, then restore it before the next poll.
    vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
      if (args[0] === lockPath && hiddenReads++ < 2) return [];
      return readdir(...args);
    }) as typeof fs.readdir);
    const held = await acquireFileLock(lockPath, { holder: "restored", ttlMs: 30_000, waitMs: 200 });
    expect((await readLockRecord(lockPath))?.token).toBe(held.token);
    await releaseFileLock(held);
  });

  it("does not expire underneath the work it guards", async () => {
    // A commit that copies a large workspace can outlast any TTL chosen in
    // advance, and a fence that opens mid-commit is worse than no fence.
    const dir = await workspace();
    const lockPath = path.join(dir, "long.lock");
    let refused: unknown = null;
    let holderDuring: string | null = null;
    await withFileLock(lockPath, { holder: "long", ttlMs: 3_000 }, async () => {
      // Longer than the TTL. Renewal keeps it held.
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      holderDuring = (await readLockRecord(lockPath))?.holder ?? null;
      // The assertion that matters is not what the expiry SAYS but what a
      // contender can do: no one else takes this lock while the work it fences
      // is still running.
      refused = await acquireFileLock(lockPath, { holder: "other", ttlMs: 1_000, waitMs: 200 })
        .then(() => null).catch((error: unknown) => error);
    });
    expect(holderDuring).toBe("long");
    expect(refused).toBeInstanceOf(FileLockHeldError);
  }, 60_000);

  it("holds against a contender even when renewal never runs", async () => {
    // Renewal is an ordinary event-loop callback. A synchronous commit, or a
    // machine under load, can starve it right past the expiry it was meant to
    // push forward — and a fence that opens because its holder was too BUSY to
    // say it was alive is the worst version of the race it exists to prevent.
    // So expiry is not on its own proof of abandonment: a contender on the same
    // host asks whether the holding process is still running.
    const dir = await workspace();
    const lockPath = path.join(dir, "starved.lock");
    // Taken WITHOUT `withFileLock`, so nothing renews it at all, but marked as
    // fencing running work — which is what `withFileLock` itself does.
    const held = await acquireFileLock(lockPath, { holder: "starved", ttlMs: 150, critical: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(Date.parse((await readLockRecord(lockPath))!.expires_at)).toBeLessThan(Date.now());

    await expect(acquireFileLock(lockPath, { holder: "other", ttlMs: 1_000, waitMs: 200 }))
      .rejects.toBeInstanceOf(FileLockHeldError);
    await releaseFileLock(held);
    // Once released it is takeable immediately, so liveness is not a way for a
    // lock to become permanent.
    const next = await acquireFileLock(lockPath, { holder: "other", ttlMs: 1_000, waitMs: 200 });
    await releaseFileLock(next);
  }, 30_000);

  it("never relinquishes the lock while renewing it", async () => {
    // Reported and reproduced: renewal used to rename the lock aside to rewrite
    // it, so for the length of that rename the canonical path did not exist and
    // a contender's create succeeded. The renewal then found the path taken on
    // its way back, deleted its own claim, and STILL returned true — two
    // holders, one of them convinced it was fencing a commit.
    const dir = await workspace();
    const lockPath = path.join(dir, "renewed.lock");
    const held = await acquireFileLock(lockPath, { holder: "holder", ttlMs: 30_000, critical: true });

    let stolen = 0;
    for (let i = 0; i < 200; i += 1) {
      // Hammered from both sides: a renewal and a contender, interleaved as
      // tightly as the event loop allows.
      const [renewed, contender] = await Promise.all([
        renewFileLock(held, 30_000),
        acquireFileLock(lockPath, { holder: "contender", ttlMs: 30_000, waitMs: 0 })
          .then((lock) => lock).catch(() => null),
      ]);
      expect(renewed).toBe(true);
      if (contender !== null) {
        stolen += 1;
        await releaseFileLock(contender);
      }
    }
    expect(stolen).toBe(0);
    await releaseFileLock(held);
  }, 60_000);

  it("reports the loss rather than overwriting a successor's claim", async () => {
    // The other half: if the lock HAS changed hands, a renewal must say so
    // rather than stamping its own expiry onto whatever record it finds.
    const dir = await workspace();
    const lockPath = path.join(dir, "lost.lock");
    const mine = await acquireFileLock(lockPath, { holder: "mine", ttlMs: 50 });
    await releaseFileLock(mine);
    const theirs = await acquireFileLock(lockPath, { holder: "theirs", ttlMs: 30_000 });

    expect(await renewFileLock(mine, 30_000)).toBe(false);
    // And the successor's record is untouched.
    expect(await renewFileLock(theirs, 30_000)).toBe(true);
    await releaseFileLock(theirs);
  }, 30_000);

  it("breaks an expired lock whose holder is gone", async () => {
    // The liveness check must not turn every expired lock into a permanent one.
    // A record naming a process that is not running, or one from another host,
    // is broken on its TTL as before.
    const dir = await workspace();
    const lockPath = path.join(dir, "dead.lock");
    await plantLock(lockPath, {
      holder: "dead", token: "t-dead",
      taken_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() - 30_000).toISOString(),
      // A pid that cannot be running, so liveness cannot answer for it.
      critical: true, pid: 0x7fff_fffe, host: os.hostname(),
    });
    const taken = await acquireFileLock(lockPath, { holder: "next", ttlMs: 1_000, waitMs: 500 });
    expect(taken.path).toBe(lockPath);
    await releaseFileLock(taken);
  }, 30_000);

  it("is never mistaken for abandoned while it is being taken", async () => {
    // The claim is the directory, created atomically; the record describing it
    // arrives a moment later. A contender that reads in between must not treat
    // the gap as abandonment — it waits out the grace instead, which a real
    // holder closes in milliseconds.
    const dir = await workspace();
    const lockPath = path.join(dir, "a.lock");
    const held = await acquireFileLock(lockPath, { holder: "a", ttlMs: 60_000 });
    const record = (await readLockRecord(lockPath))!;
    expect(record.token).toBe(held.token);
    expect(Date.parse(record.expires_at)).toBeGreaterThan(Date.now());

    // A directory with no record at all: a holder that died in that gap.
    const orphan = path.join(dir, "orphan.lock");
    await fs.mkdir(orphan, { recursive: true });
    await expect(acquireFileLock(orphan, { holder: "b", ttlMs: 1_000, waitMs: 300 }))
      .rejects.toBeInstanceOf(FileLockHeldError);
    await releaseFileLock(held);
  }, 30_000);

  it("lets exactly one contender break a stale lock", async () => {
    const dir = await workspace();
    const lockPath = path.join(dir, "b.lock");
    await plantLock(lockPath, {
      holder: "dead", token: "t", taken_at: new Date(0).toISOString(),
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    // Long-lived once taken, so a winner cannot expire and be broken again
    // mid-test: what is being measured is how many contenders get through the
    // ONE break, not how many handoffs fit in a window.
    const winners = await Promise.all(Array.from({ length: 6 }, () =>
      acquireFileLock(lockPath, { holder: "c", ttlMs: 30_000, waitMs: 1_500 })
        .then((lock) => lock, () => null)));
    // Retire only the observed owner record, not the canonical directory:
    // exactly one wins it, and the rest wait out the new holder.
    expect(winners.filter(Boolean)).toHaveLength(1);
    expect((await readLockRecord(lockPath))?.holder).toBe("c");
    await releaseFileLock(winners.find(Boolean)!);
  }, 60_000);

  it("never displaces a successor created after the final stale observation", async () => {
    const dir = await workspace();
    const lockPath = path.join(dir, "replacement.lock");
    await plantLock(lockPath, {
      holder: "dead", token: "old", taken_at: new Date(0).toISOString(),
      expires_at: new Date(0).toISOString(),
    });
    const rename = fs.rename.bind(fs);
    let successor: Awaited<ReturnType<typeof acquireFileLock>> | undefined;
    let movedCanonical = false;
    vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      if (!successor && (source === lockPath || source === path.join(lockPath, ownerRecordName("old")))) {
        await fs.unlink(path.join(lockPath, ownerRecordName("old")));
        await fs.rmdir(lockPath);
        successor = await acquireFileLock(lockPath, { holder: "successor", ttlMs: 30_000 });
      }
      if (source === lockPath) movedCanonical = true;
      return rename(source, destination);
    });
    await expect(acquireFileLock(lockPath, { holder: "contender", ttlMs: 30_000, waitMs: 200 }))
      .rejects.toBeInstanceOf(FileLockHeldError);
    expect(successor).toBeDefined();
    expect((await readLockRecord(lockPath))?.token).toBe(successor!.token);
    expect(movedCanonical).toBe(false);
    await releaseFileLock(successor!);
  });

  it("does not release a lock that is no longer the one it took", async () => {
    const dir = await workspace();
    const lockPath = path.join(dir, "c.lock");
    const mine = await acquireFileLock(lockPath, { holder: "a", ttlMs: 1 });
    // A successor takes over after ours expires.
    const theirs = await acquireFileLock(lockPath, { holder: "b", ttlMs: 60_000, waitMs: 3_000 });
    await releaseFileLock(mine);
    // Unlinking the name would have dropped the successor's lock.
    expect((await readLockRecord(lockPath))?.token).toBe(theirs.token);
    await releaseFileLock(theirs);
  }, 60_000);

  it("serialises a read-modify-write against a second process", async () => {
    const dir = await workspace();
    const counter = path.join(dir, "counter.json");
    await fs.writeFile(counter, JSON.stringify({ n: 0 }), "utf-8");
    const lockPath = path.join(dir, "counter.lock");
    const here = path.dirname(new URL(import.meta.url).pathname);
    const script = path.join(dir, "bump.mjs");
    await fs.writeFile(script, `
import { withFileLock } from ${JSON.stringify(path.join(here, "..", "dist", "lib", "workflow", "file-lock.js"))};
import fs from "node:fs/promises";
for (let i = 0; i < 20; i += 1) {
  await withFileLock(${JSON.stringify(lockPath)}, { holder: "child", ttlMs: 10_000, waitMs: 60_000 }, async () => {
    const n = JSON.parse(await fs.readFile(${JSON.stringify(counter)}, "utf-8")).n;
    await new Promise((r) => setTimeout(r, 1));
    await fs.writeFile(${JSON.stringify(counter)}, JSON.stringify({ n: n + 1 }), "utf-8");
  });
}
`, "utf-8");
    const child = run(process.execPath, [script]);
    for (let i = 0; i < 20; i += 1) {
      await withFileLock(lockPath, { holder: "parent", ttlMs: 10_000, waitMs: 60_000 }, async () => {
        const n = JSON.parse(await fs.readFile(counter, "utf-8")).n as number;
        await new Promise((resolve) => setTimeout(resolve, 1));
        await fs.writeFile(counter, JSON.stringify({ n: n + 1 }), "utf-8");
      });
    }
    await child;
    // 40 increments, none lost. Without the lock the read and the write are two
    // operations and the interleaving eats updates.
    expect(JSON.parse(await fs.readFile(counter, "utf-8")).n).toBe(40);
  }, 120_000);
});
