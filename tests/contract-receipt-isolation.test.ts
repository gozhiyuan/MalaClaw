import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTaskWorkspace, injectProducerReceipts } from "../src/lib/workflow/task-workspace.js";

/** A receipt is provenance, not authority.
 *
 * The kernel writes producer receipts so a measurement can verify WHO produced
 * the artifact it is reducing. It listed the paths the producer read, and the
 * isolation layer copied every one of them into the consumer's workspace —
 * so a producer that read `sources/**` handed those bytes to a measurement
 * that declared none of them. "A worker sees only what its unit declared" was
 * then false for every unit that consumed a receipt. */

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

async function workspaceWithReceipt(): Promise<{ canonical: string; root: string; index: unknown }> {
  const canonical = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-receipt-"));
  dirs.push(canonical);
  await fs.mkdir(path.join(canonical, "reviews"), { recursive: true });
  await fs.mkdir(path.join(canonical, "secrets"), { recursive: true });
  await fs.writeFile(path.join(canonical, "reviews", "scorecard.json"), "{}", "utf-8");
  await fs.writeFile(path.join(canonical, "secrets", "private.txt"), "not for this unit", "utf-8");

  const artifacts = path.join(canonical, ".malaclaw", "flow", "artifacts");
  await fs.mkdir(artifacts, { recursive: true });
  await fs.writeFile(path.join(artifacts, "review.json"), JSON.stringify({
    version: 1,
    outputs: [{ path: "reviews/scorecard.json", digest: "a".repeat(64) }],
    // The producer legitimately read this. The consumer did not declare it.
    producer_reads: ["secrets/**"],
  }), "utf-8");

  // A measurement that declares only the artifact it reduces.
  const workspace = await createTaskWorkspace(canonical, {
    unitKey: "acquire", reads: ["reviews/**"], writes: [], owns: [], outputs: [],
  }, { invocationId: "inv-1", snapshotId: "snap-1" });
  dirs.push(workspace.root);
  await injectProducerReceipts(canonical, workspace, ["reviews/**"]);
  const index = JSON.parse(await fs.readFile(
    path.join(workspace.root, ".malaclaw", "flow", "producer-receipts.json"), "utf-8"));
  return { canonical, root: workspace.root, index };
}

describe("producer receipts do not widen what a unit can see", () => {
  it("refuses to copy a path the consumer never declared", async () => {
    const { root } = await workspaceWithReceipt();
    await expect(fs.readFile(path.join(root, "secrets", "private.txt"), "utf-8")).rejects.toThrow();
  });

  it("still delivers the receipt itself, which is what provenance needs", async () => {
    const { root, index } = await workspaceWithReceipt();
    expect((index as { receipts: string[] }).receipts).toContain("review.json");
    await expect(fs.readFile(
      path.join(root, ".malaclaw", "flow", "artifacts", "review.json"), "utf-8")).resolves.toContain("producer_reads");
  });

  it("names the paths it declined, so the consumer can fail closed and say why", async () => {
    const { index } = await workspaceWithReceipt();
    // Silently omitting them would leave the acquisition verifying a digest
    // over bytes it never received and reporting a pass.
    expect((index as { undeclared_producer_reads: string[] }).undeclared_producer_reads)
      .toContain("secrets/**");
  });

  it("still delivers what the consumer DID declare", async () => {
    const { root } = await workspaceWithReceipt();
    await expect(fs.readFile(path.join(root, "reviews", "scorecard.json"), "utf-8")).resolves.toBe("{}");
  });
});
