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

it("lets an operator reopen supersede interrupted attempts that all applied effects", async () => {
  const { WorkflowDef: Wf } = await import("../src/lib/schema.js");
  const { runFlow, reopenFlowFrom } = await import("../src/lib/workflow/engine.js");
  const { ScriptRuntime } = await import("../src/lib/workflow/runtimes/script.js");
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-reopen-supersede-"));
  dirs.push(ws);
  const wf = Wf.parse({ ir_version: 2, stages: [{
    id: "produce", owner: "eng", kind: "mutation", runtime: "script",
    owns: ["out/**"], writes: ["out/result.txt"], outputs: ["out/result.txt"],
    command: { cmd: process.execPath, args: ["-e", "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/result.txt','v1')"] } }] });
  const run = () => runFlow({ workflow: wf, workspaceDir: ws, runtime: new ScriptRuntime() }).catch(() => {});
  await run();
  // Two attempts from processes that died after applying, neither judged.
  for (const [invocation, key] of [["11111111-aaaa-4aaa-8aaa-111111111111", "k-a"], ["22222222-bbbb-4bbb-8bbb-222222222222", "k-b"]]) {
    for (const to of ["prepared", "dispatched", "applied"]) {
      await appendTransition(ws, { invocation_id: invocation, idempotency_key: key, unit_key: "produce", to, at,
        intended_effects: ["out/result.txt"], applied_effects: to === "applied" ? ["out/result.txt"] : [], runner_id: "dead" } as Parameters<typeof appendTransition>[1]);
    }
  }
  const state = (await loadFlowState(ws))!;
  state.status = "idle";
  state.units.produce = { ...state.units.produce, status: "pending", rounds: 0, attempts: 0 };
  await saveFlowState(ws, state);
  await run();
  const blocked = (await loadFlowState(ws))!;
  expect(activeBlocks(blocked).map((b) => b.outcome)).toEqual(["requires_reconciliation"]);
  expect(blocked.units.produce.lastError).toMatch(/all applied effects.*reopen/);

  await reopenFlowFrom(ws, wf, "produce");
  await run();
  const done = (await loadFlowState(ws))!;
  expect(done.status).toBe("completed");
  expect(activeBlocks(done)).toEqual([]);
  const last = new Map((await readJournal(ws, "produce")).map((e) => [e.invocation_id, e.to]));
  expect([...last.values()].every((to) => to === "committed" || to === "reconciled")).toBe(true);
});

it("finishes the state update when a reconciliation is replayed after a crash", async () => {
  const ws = await uncertainWorkspace();
  // The journal entry landed; the process died before flow state was saved.
  await reconcileAttempt(ws, "produce", INV, "killed before commit");
  const lost = (await loadFlowState(ws))!;
  await saveFlowState(ws, raiseBlock({ ...lost, blocks: [] }, {
    id: reconcileBlockId("produce", INV), outcome: "requires_reconciliation", unit_key: "produce",
    objective: "produce", before: {}, after: {}, changed_files: [], created_at: at, corrective_capability: "operator",
  }));
  await reconcileAttempt(ws, "produce", INV, "killed before commit");
  expect(activeBlocks((await loadFlowState(ws))!)).toEqual([]);
  expect((await readJournal(ws, "produce")).filter((e) => e.to === "reconciled")).toHaveLength(1);
});
