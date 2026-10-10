import { describe, expect, it, vi } from "vitest";
import { withCancellationWatch } from "../src/lib/workflow/cancellation-watch.js";

describe("operator cancellation watch", () => {
  it("rejects a nominal worker success when control observation failed", async () => {
    const controller = new AbortController();
    const error = new Error("unreadable operator control");
    await expect(withCancellationWatch("fixture", controller, async () => {
      await new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
      return "success";
    }, { intervalMs: 5, read: async () => { throw error; } })).rejects.toBe(error);
    expect(controller.signal.reason).toBe(error);
  });

  it("drains a pending read and never aborts after the worker ended", async () => {
    const controller = new AbortController();
    let resolveRead!: (value: { action: "cancel"; requestedAt: string }) => void;
    const read = vi.fn(() => new Promise<{ action: "cancel"; requestedAt: string }>(resolve => { resolveRead = resolve; }));
    let finish!: () => void;
    const worker = new Promise<void>(resolve => { finish = resolve; });
    const watched = withCancellationWatch("fixture", controller, () => worker, { intervalMs: 5, read });
    let settled = false;
    void watched.then(() => { settled = true; });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    finish();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    resolveRead({ action: "cancel", requestedAt: new Date().toISOString() });
    await watched;
    expect(controller.signal.aborted).toBe(false);
  });

  it("observes cancellation for the worker lifetime", async () => {
    const controller = new AbortController();
    const read = vi.fn(async () => ({ action: "cancel" as const, requestedAt: new Date().toISOString() }));
    await withCancellationWatch("fixture", controller, async () => {
      await new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
    }, { intervalMs: 5, read });
    expect(controller.signal.aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
