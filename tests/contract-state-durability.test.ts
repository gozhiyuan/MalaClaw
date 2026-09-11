import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import {
  initFlowState, loadFlowState, saveFlowState, StaleFlowStateError,
} from "../src/lib/workflow/state.js";
import { acquireLease } from "../src/lib/workflow/leases.js";

/** What has to survive a crash and a race.
 *
 * Atomic rename makes each snapshot complete; it does not make the SEQUENCE of
 * snapshots ordered, and an exclusive-create lock file with nothing in it
 * cannot be told from an abandoned one. Both failures are silent: the first
 * leaves an older snapshot as the durable state a recovery reads, the second
 * wedges a unit forever. */

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "a", owner: "x" }] });

async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-durable-"));
  dirs.push(dir);
  await initFlowState(workflow, dir);
  return dir;
}

describe("flow state cannot move backwards", () => {
  it("advances a generation on every save", async () => {
    const dir = await workspace();
    const first = (await loadFlowState(dir))!;
    const before = first.generation;
    await saveFlowState(dir, first);
    expect((await loadFlowState(dir))!.generation).toBeGreaterThan(before);
  });

  it("refuses a writer holding a snapshot another writer has already advanced", async () => {
    const dir = await workspace();
    // Two readers of the same snapshot, as two foreach workers are.
    const a = (await loadFlowState(dir))!;
    const b = (await loadFlowState(dir))!;
    a.units.one = { status: "succeeded" } as never;
    await saveFlowState(dir, a);

    b.units.two = { status: "succeeded" } as never;
    // Without the check this rename lands last and silently becomes the durable
    // state — losing everything the newer snapshot recorded.
    await expect(saveFlowState(dir, b)).rejects.toThrow(StaleFlowStateError);
    expect((await loadFlowState(dir))!.units.one).toBeDefined();
  });

  it("orders concurrent saves from this process instead of interleaving them", async () => {
    const dir = await workspace();
    const state = (await loadFlowState(dir))!;
    // Same object, saved concurrently: the queue serialises them so each read
    // of the generation counter sees the previous write's result.
    await Promise.all([
      saveFlowState(dir, state), saveFlowState(dir, state), saveFlowState(dir, state),
    ]);
    expect((await loadFlowState(dir))!.generation).toBeGreaterThanOrEqual(3);
  });
});

/** Plants a lock the way a crashed holder would leave one. The lock is a
 * directory whose owner record names the token. */
async function plantLock(lockPath: string, record: Record<string, unknown>): Promise<void> {
  const { ownerRecordName } = await import("../src/lib/workflow/file-lock.js");
  await fs.mkdir(lockPath, { recursive: true });
  await fs.writeFile(
    path.join(lockPath, ownerRecordName(record.token as string)),
    JSON.stringify(record), "utf-8");
}

describe("a crash cannot wedge the acquisition lock", () => {
  it("breaks an expired lock left behind by a dead process", async () => {
    const dir = await workspace();
    const lock = path.join(dir, ".malaclaw", "leases", "unit-a.json.lock");
    // Exactly what a process that died between taking the lock and releasing
    // it leaves behind.
    await plantLock(lock, {
      holder: "99999", token: "dead-token",
      taken_at: new Date(Date.now() - 600_000).toISOString(),
      expires_at: new Date(Date.now() - 570_000).toISOString(),
    });

    const result = await acquireLease(dir, "unit-a", "worker", 60_000, Date.now());
    expect(result.status).toBe("acquired");
  }, 30_000);

  it("breaks a lock that records no owner at all", async () => {
    // Left by a version that recorded nothing, or by a holder that died between
    // creating the directory and describing itself. Nobody can prove it is
    // alive, and refusing forever on that basis is the wedge — so it is broken
    // once it has been unexplained for longer than any real holder would take.
    const dir = await workspace();
    const lock = path.join(dir, ".malaclaw", "leases", "unit-b.json.lock");
    await fs.mkdir(lock, { recursive: true });
    // Aged past the grace, which is what a crash looks like from outside.
    const long = new Date(Date.now() - 600_000);
    await fs.utimes(lock, long, long);
    expect((await acquireLease(dir, "unit-b", "worker", 60_000, Date.now())).status).toBe("acquired");
  }, 30_000);

  it("does not take a lock while it is genuinely held", async () => {
    // The invariant is about the lock, not about the caller's patience: an
    // acquisition waits out a live holder rather than breaking it. Asserted by
    // WHEN it returns, so it stays true whatever wait budget the lease helpers
    // are given.
    const dir = await workspace();
    const lock = path.join(dir, ".malaclaw", "leases", "unit-c.json.lock");
    const liveUntil = Date.now() + 1_500;
    await plantLock(lock, {
      holder: String(process.pid), token: "live-token",
      taken_at: new Date().toISOString(),
      expires_at: new Date(liveUntil).toISOString(),
    });
    const result = await acquireLease(dir, "unit-c", "worker", 60_000, Date.now());
    expect(result.status).toBe("acquired");
    expect(Date.now()).toBeGreaterThanOrEqual(liveUntil);
  }, 30_000);
});
