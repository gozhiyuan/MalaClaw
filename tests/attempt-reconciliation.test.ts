import { it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { initFlowState, loadFlowState, saveFlowState } from "../src/lib/workflow/state.js";
import { appendTransition, readJournal } from "../src/lib/workflow/attempts.js";
import { activeBlocks, raiseBlock } from "../src/lib/workflow/blocks.js";
import { acquireLease } from "../src/lib/workflow/leases.js";
import { reconcileAttempt, reconcileBlockId } from "../src/lib/workflow/attempt-reconciliation.js";

/** An operator's "this attempt applied nothing" is an attestation about one
 * exact invocation. It may settle uncertainty; it may not contradict the
 * journal, act on a unit someone holds, or race a running coordinator. */

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const INV = "11111111-1111-4111-8111-111111111111";
const at = "2026-10-10T12:00:00.000Z";
const step = (to: string, applied: string[] = []) => ({
  invocation_id: INV, idempotency_key: "k1", unit_key: "produce", to, at,
  intended_effects: ["out/result.txt"], applied_effects: applied,
}) as Parameters<typeof appendTransition>[1];

async function uncertainWorkspace(journal: string[] = ["prepared", "dispatched"], applied = false) {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-attempt-reconcile-"));
  dirs.push(ws);
  const wf = WorkflowDef.parse({ ir_version: 2, stages: [{
    id: "produce", owner: "eng", kind: "mutation", runtime: "script",
    owns: ["out/**"], writes: ["out/result.txt"], outputs: ["out/result.txt"],
    command: { cmd: "node", args: ["-e", ""] } }] });
  const state = await initFlowState(wf, ws);
  state.status = "paused_blocker";
  state.units.produce.contractOutcome = "requires_reconciliation";
  await saveFlowState(ws, raiseBlock(state, {
    id: reconcileBlockId("produce", INV), outcome: "requires_reconciliation", unit_key: "produce",
    objective: "produce", before: {}, after: {}, changed_files: [], created_at: at,
    corrective_capability: "operator",
  }));
  for (const to of journal) await appendTransition(ws, step(to, applied && to === "applied" ? ["out/result.txt"] : []));
  return ws;
}

it("settles an uncertain, unapplied attempt and clears exactly its block", async () => {
  const ws = await uncertainWorkspace();
  await reconcileAttempt(ws, "produce", INV, "killed before commit");
  expect((await readJournal(ws, "produce")).map((e) => e.to)).toEqual(["prepared", "dispatched", "reconciled"]);
  const state = (await loadFlowState(ws))!;
  expect(activeBlocks(state)).toEqual([]);
  expect(state.units.produce.contractOutcome).toBeUndefined();
  expect(state.units.produce.lastError).toBeUndefined();
  // Only a digest of the operator's reason is retained.
  expect(JSON.stringify(await readJournal(ws, "produce"))).not.toContain("killed before commit");
});

it("replays the same decision and refuses a contradictory one", async () => {
  const ws = await uncertainWorkspace();
  await reconcileAttempt(ws, "produce", INV, "killed before commit");
  await reconcileAttempt(ws, "produce", INV, "killed before commit");
  expect((await readJournal(ws, "produce")).filter((e) => e.to === "reconciled")).toHaveLength(1);
  await expect(reconcileAttempt(ws, "produce", INV, "a different account")).rejects.toThrow(/different/);
});

it("refuses to attest 'not applied' when the journal records applied effects", async () => {
  const ws = await uncertainWorkspace(["prepared", "dispatched", "applied"], true);
  await expect(reconcileAttempt(ws, "produce", INV, "x")).rejects.toThrow(/applied effects/);
  expect((await readJournal(ws, "produce")).map((e) => e.to)).not.toContain("reconciled");
});

it("refuses an invocation that is not uncertain", async () => {
  const ws = await uncertainWorkspace(["prepared", "dispatched", "committed"]);
  await expect(reconcileAttempt(ws, "produce", INV, "x")).rejects.toThrow(/not an uncertain attempt/);
  await expect(reconcileAttempt(ws, "produce", "22222222-2222-4222-8222-222222222222", "x")).rejects.toThrow(/not an uncertain attempt/);
});

it("refuses while a coordinator runs or a live lease holds the unit", async () => {
  const running = await uncertainWorkspace();
  const state = (await loadFlowState(running))!;
  state.status = "running";
  await saveFlowState(running, state);
  await expect(reconcileAttempt(running, "produce", INV, "x")).rejects.toThrow(/coordinator/);

  const leased = await uncertainWorkspace();
  await acquireLease(leased, "produce", "produce@1", 60_000, Date.now(), INV);
  await expect(reconcileAttempt(leased, "produce", INV, "x")).rejects.toThrow(/lease/);
});
