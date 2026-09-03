import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { acquireLease, renewLease, releaseLease, readLease, classifyHealth } from "../src/lib/workflow/leases.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-leases-"));
  dirs.push(dir);
  return dir;
}
const POLICY = { stalled_renewals: 3, stalled_ms: 600_000 };
const NOW = Date.parse("2026-09-01T12:00:00.000Z");
const attempt = {
  invocation_id: "i1", idempotency_key: "k", unit_key: "u", to: "dispatched" as const,
  at: new Date(NOW).toISOString(), intended_effects: [], applied_effects: [],
};

describe("durable leases", () => {
  it("acquires a lease and persists it", async () => {
    const dir = await workspace();
    expect((await acquireLease(dir, "u", "worker-17", 60_000, NOW)).status).toBe("acquired");
    expect((await readLease(dir, "u"))?.lease_owner).toBe("worker-17");
  });

  it("refuses a second owner while the lease is live", async () => {
    const dir = await workspace();
    await acquireLease(dir, "u", "worker-17", 60_000, NOW);
    expect((await acquireLease(dir, "u", "worker-99", 60_000, NOW + 1_000)).status).toBe("held_by_other");
  });

  it("permits takeover only after expiry", async () => {
    const dir = await workspace();
    await acquireLease(dir, "u", "worker-17", 60_000, NOW);
    expect((await acquireLease(dir, "u", "worker-99", 60_000, NOW + 60_001)).status).toBe("acquired");
  });

  it("refuses renewal presenting a token it does not hold", async () => {
    const dir = await workspace();
    await acquireLease(dir, "u", "worker-17", 60_000, NOW);
    await expect(renewLease(dir, "u", "not-the-token", 1, 60_000, NOW + 1_000)).rejects.toThrow(/stale/i);
  });

  it("resets the no-progress counter when the progress sequence advances", async () => {
    const dir = await workspace();
    const held = await acquireLease(dir, "u", "worker-17", 60_000, NOW);
    const token = held.lease!.token;
    await renewLease(dir, "u", token, 1, 60_000, NOW + 1_000);
    await renewLease(dir, "u", token, 1, 60_000, NOW + 2_000);
    const stalled = await readLease(dir, "u");
    expect(stalled?.renewals_without_progress).toBe(1);
    await renewLease(dir, "u", token, 2, 60_000, NOW + 3_000);
    expect((await readLease(dir, "u"))?.renewals_without_progress).toBe(0);
  });

  it("releases a lease so another owner may take it immediately", async () => {
    const dir = await workspace();
    const held = await acquireLease(dir, "u", "worker-17", 60_000, NOW);
    await releaseLease(dir, "u", held.lease!.token);
    expect((await acquireLease(dir, "u", "worker-99", 60_000, NOW + 1)).status).toBe("acquired");
  });

  it("reports a live attempt with recent progress as progressing", async () => {
    const dir = await workspace();
    await acquireLease(dir, "u", "worker-17", 60_000, NOW);
    expect(classifyHealth((await readLease(dir, "u"))!, attempt, NOW + 1_000, POLICY))
      .toBe("running_progressing");
  });

  it("marks a long run without progress stalled, and never terminates it", async () => {
    const dir = await workspace();
    const held = await acquireLease(dir, "u", "worker-17", 3_600_000, NOW);
    for (let index = 0; index < 4; index += 1) {
      await renewLease(dir, "u", held.lease!.token, 1, 3_600_000, NOW + index * 1_000);
    }
    // Long-running is not the same as dead: only lease expiry terminates.
    expect(classifyHealth((await readLease(dir, "u"))!, attempt, NOW + 5_000, POLICY))
      .toBe("running_stalled");
  });

  it("reports an expired lease mid-dispatch as provider_uncertain", async () => {
    const dir = await workspace();
    await acquireLease(dir, "u", "worker-17", 1_000, NOW);
    expect(classifyHealth((await readLease(dir, "u"))!, attempt, NOW + 2_000, POLICY))
      .toBe("provider_uncertain");
  });

  it("reports an expired lease with applied effects as requiring reconciliation", async () => {
    const dir = await workspace();
    await acquireLease(dir, "u", "worker-17", 1_000, NOW);
    const applied = { ...attempt, to: "interrupted" as const, applied_effects: ["provider:call"] };
    expect(classifyHealth((await readLease(dir, "u"))!, applied, NOW + 2_000, POLICY))
      .toBe("requires_reconciliation");
  });

  it("reports an expired lease with no applied effects as worker_lost", async () => {
    const dir = await workspace();
    await acquireLease(dir, "u", "worker-17", 1_000, NOW);
    expect(classifyHealth((await readLease(dir, "u"))!, { ...attempt, to: "interrupted" }, NOW + 2_000, POLICY))
      .toBe("worker_lost");
  });
});
