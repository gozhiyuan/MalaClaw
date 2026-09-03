import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  acquireLease, renewLease, releaseLease, readLease, assertLeaseHeld, startHeartbeat,
} from "../src/lib/workflow/leases.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-lease-safe-"));
  dirs.push(dir);
  return dir;
}
const NOW = Date.parse("2026-09-01T12:00:00.000Z");

describe("lease safety", () => {
  it("gives exactly one winner under concurrent acquisition", async () => {
    const dir = await workspace();
    // Temp-and-rename is atomic replacement, not atomic acquisition: both
    // callers would observe an absent lease and both would win.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) => acquireLease(dir, "u", `worker-${index}`, 60_000, NOW)));
    expect(results.filter((result) => result.status === "acquired")).toHaveLength(1);
  });

  it("issues a monotonic generation on each takeover", async () => {
    const dir = await workspace();
    const first = await acquireLease(dir, "u", "worker-1", 1_000, NOW);
    const second = await acquireLease(dir, "u", "worker-2", 1_000, NOW + 2_000);
    expect(second.lease!.generation).toBeGreaterThan(first.lease!.generation);
  });

  it("refuses a renewal presenting a stale token", async () => {
    const dir = await workspace();
    const first = await acquireLease(dir, "u", "worker-1", 1_000, NOW);
    await acquireLease(dir, "u", "worker-2", 60_000, NOW + 2_000);
    await expect(renewLease(dir, "u", first.lease!.token, 1, 60_000, NOW + 3_000))
      .rejects.toThrow(/stale|token/i);
  });

  it("refuses a commit from a superseded owner", async () => {
    const dir = await workspace();
    const first = await acquireLease(dir, "u", "worker-1", 1_000, NOW);
    await acquireLease(dir, "u", "worker-2", 60_000, NOW + 2_000);
    // Without fencing, a slow worker-1 could commit effects after takeover.
    await expect(assertLeaseHeld(dir, "u", first.lease!.token)).rejects.toThrow(/superseded|stale/i);
  });

  it("accepts a commit from the current owner", async () => {
    const dir = await workspace();
    const held = await acquireLease(dir, "u", "worker-1", 60_000, NOW);
    await expect(assertLeaseHeld(dir, "u", held.lease!.token)).resolves.toBeUndefined();
  });

  it("renews from a supervisor heartbeat even when the runtime emits nothing", async () => {
    const dir = await workspace();
    const held = await acquireLease(dir, "u", "worker-1", 200, Date.now());
    const stop = startHeartbeat(dir, "u", held.lease!.token, 50);
    await new Promise((resolve) => setTimeout(resolve, 320));
    stop();
    // A runtime with no event stream must not lose its lease for being quiet.
    expect(Date.parse((await readLease(dir, "u"))!.lease_expires_at)).toBeGreaterThan(Date.now());
  });

  it("stops renewing once released", async () => {
    const dir = await workspace();
    const held = await acquireLease(dir, "u", "worker-1", 200, Date.now());
    const stop = startHeartbeat(dir, "u", held.lease!.token, 50);
    await releaseLease(dir, "u", held.lease!.token);
    stop();
    expect(await acquireLease(dir, "u", "worker-2", 60_000, Date.now())).toMatchObject({ status: "acquired" });
  });
});
