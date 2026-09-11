import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  idempotencyKey, claimIdempotencyKey, lookupClaim,
  appendTransition, readJournal, currentState, reconcile,
} from "../src/lib/workflow/attempts.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-attempts-"));
  dirs.push(dir);
  return dir;
}
const transition = (overrides: Record<string, unknown> = {}) => ({
  invocation_id: "inv-1", idempotency_key: "k1", unit_key: "repair",
  to: "prepared", at: new Date().toISOString(), intended_effects: ["src/a.ts"],
  applied_effects: [], ...overrides,
});

describe("attempt journal", () => {
  it("derives a stable idempotency key from unit, objective, strategy and inputs", () => {
    expect(idempotencyKey("repair", "obj1", "strat1", "d".repeat(64)))
      .toBe(idempotencyKey("repair", "obj1", "strat1", "d".repeat(64)));
    expect(idempotencyKey("repair", "obj1", "strat1", "d".repeat(64)))
      .not.toBe(idempotencyKey("repair", "obj1", "strat1", "e".repeat(64)));
  });

  it("claims a key exclusively", async () => {
    const dir = await workspace();
    expect(await claimIdempotencyKey(dir, "k1", "inv-1")).toBe("claimed");
    expect(await claimIdempotencyKey(dir, "k1", "inv-2")).toBe("already_claimed");
  });

  it("returns the owning invocation for an existing claim", async () => {
    const dir = await workspace();
    await claimIdempotencyKey(dir, "k1", "inv-1");
    expect((await lookupClaim(dir, "k1"))?.invocation_id).toBe("inv-1");
  });

  it("re-claims idempotently for the same invocation after a crash", async () => {
    const dir = await workspace();
    await claimIdempotencyKey(dir, "k1", "inv-1");
    expect(await claimIdempotencyKey(dir, "k1", "inv-1")).toBe("claimed");
  });

  it("retains every transition rather than overwriting one file", async () => {
    const dir = await workspace();
    await appendTransition(dir, transition({ to: "prepared" }) as never);
    await appendTransition(dir, transition({ to: "dispatched" }) as never);
    await appendTransition(dir, transition({ to: "applied", applied_effects: ["src/a.ts"] }) as never);
    const journal = await readJournal(dir, "repair");
    expect(journal.map((entry) => entry.to)).toEqual(["prepared", "dispatched", "applied"]);
  });

  it("derives the current state from the last transition", async () => {
    const dir = await workspace();
    await appendTransition(dir, transition({ to: "prepared" }) as never);
    await appendTransition(dir, transition({ to: "dispatched" }) as never);
    expect((await currentState(dir, "repair", "inv-1"))?.to).toBe("dispatched");
  });

  it("treats an attempt left dispatched as uncertain, never resumable", async () => {
    const dir = await workspace();
    await appendTransition(dir, transition({ to: "dispatched" }) as never);
    const result = await reconcile(dir, "repair");
    expect(result.uncertain).toHaveLength(1);
    expect(result.resumable).toHaveLength(0);
  });

  it("treats a committed attempt as neither uncertain nor resumable", async () => {
    const dir = await workspace();
    await appendTransition(dir, transition({ to: "prepared" }) as never);
    await appendTransition(dir, transition({ to: "committed", applied_effects: ["src/a.ts"] }) as never);
    const result = await reconcile(dir, "repair");
    expect(result.uncertain).toHaveLength(0);
    expect(result.resumable).toHaveLength(0);
  });

  it("treats an interrupted attempt with no applied effects as resumable", async () => {
    const dir = await workspace();
    await appendTransition(dir, transition({ to: "prepared" }) as never);
    await appendTransition(dir, transition({ to: "interrupted" }) as never);
    expect((await reconcile(dir, "repair")).resumable).toHaveLength(1);
  });

  it("never auto-redispatches an uncertain external effect", async () => {
    const dir = await workspace();
    await appendTransition(dir, transition({ to: "dispatched", intended_effects: ["provider:search"] }) as never);
    const result = await reconcile(dir, "repair");
    // At-least-once with idempotent effects. Exactly-once across a provider
    // boundary is not achievable and is not claimed.
    expect(result.uncertain[0].intended_effects).toEqual(["provider:search"]);
    expect(result.resumable).toHaveLength(0);
  });

  it("throws on a malformed journal line rather than skipping it", async () => {
    const dir = await workspace();
    await appendTransition(dir, transition() as never);
    await fs.appendFile(path.join(dir, ".malaclaw", "attempts", "repair.ndjson"), '{"to":"nonsense"}\n', "utf-8");
    // A skipped line is a missing attempt, and a missing attempt reads as work
    // that never happened.
    await expect(readJournal(dir, "repair")).rejects.toThrow(/malformed attempt journal/);
  });
});

describe("an attempt that applied effects is never merely resumable", () => {
  it("classifies applied-then-failed as uncertain", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-recon-"));
    try {
      const base = { unit_key: "repair", idempotency_key: "k1", invocation_id: "inv-1",
                     intended_effects: ["src/a.ts"] };
      await appendTransition(dir, { ...base, to: "prepared", at: new Date().toISOString(), applied_effects: [] });
      await appendTransition(dir, { ...base, to: "applied", at: new Date().toISOString(), applied_effects: ["src/a.ts"] });
      // The terminal entry carries no effects, so reading only the last entry
      // reported this attempt as having done nothing.
      await appendTransition(dir, { ...base, to: "failed", at: new Date().toISOString(), applied_effects: [] });
      const { resumable, uncertain } = await reconcile(dir, "repair");
      expect(resumable).toEqual([]);
      expect(uncertain.map((entry) => entry.to)).toEqual(["failed"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
