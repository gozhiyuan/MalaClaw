import { it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow, checkRunLimits, retryFailedFlow } from "../src/lib/workflow/engine.js";
import { loadFlowState, saveFlowState } from "../src/lib/workflow/state.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";
import { registerWorkerRuntime } from "../src/lib/workflow/runtimes/registry.js";
import { CLI_HARNESS_CAPABILITIES, effectRoot, type StageRunResult } from "../src/lib/workflow/runtimes/base.js";

/** Unknown usage is not zero usage.
 *
 * Spend was recorded only from a returned worker's usage report. A model
 * worker that timed out before reporting, or one killed outright, was charged
 * nothing, and the run's limits then judged the remaining budget as if that
 * attempt had been free. The engine cannot measure what it never saw, so it
 * records that it did not see it. */

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-usage-"));
  dirs.push(dir);
  return dir;
}

function modelRuntime(id: string, usage: StageRunResult["usage"], outcome: StageRunResult["outcome"] = "success") {
  registerWorkerRuntime({
    id, capabilities: CLI_HARNESS_CAPABILITIES,
    checkAvailable: async () => ({ available: true, supports_headless: true }),
    async runStage(req) {
      const root = effectRoot(req);
      await fs.mkdir(path.join(root, "out"), { recursive: true });
      await fs.writeFile(path.join(root, "out", "a.md"), "# drafted\n\nbody\n", "utf-8");
      return { outcome, producedFiles: ["out/a.md"], usage };
    },
  });
}

const workflow = (runtime: string, extra: Record<string, unknown> = {}) => WorkflowDef.parse({
  ir_version: 2, ...extra,
  stages: [{ id: "draft", owner: "eng", runtime, outputs: ["out/a.md"], retry: { max_attempts: 1 } }],
});

const run = (dir: string, wf: WorkflowDef) =>
  runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});

it("records a usage-metering worker that reported no usage as unmetered, not as zero", async () => {
  const dir = await workspace();
  modelRuntime("test-silent-model", undefined);
  await run(dir, workflow("test-silent-model"));
  const state = (await loadFlowState(dir))!;
  expect(state.telemetry.recordedTokens).toBe(0);
  expect(state.telemetry.unmeteredAttempts).toEqual([
    expect.objectContaining({ unit_key: "draft", reason: "usage_not_reported" }),
  ]);
});

it("does not mark a reported attempt, or a deterministic one, as unmetered", async () => {
  const dir = await workspace();
  modelRuntime("test-metered-model", { total_tokens: 1200 });
  await run(dir, workflow("test-metered-model"));
  const state = (await loadFlowState(dir))!;
  expect(state.telemetry.recordedTokens).toBe(1200);
  expect(state.telemetry.unmeteredAttempts).toEqual([]);

  const scripted = await workspace();
  await run(scripted, WorkflowDef.parse({ ir_version: 2, stages: [{
    id: "draft", owner: "eng", runtime: "script", outputs: ["out/a.md"],
    command: { cmd: process.execPath, args: ["-e",
      "require('fs').mkdirSync('out',{recursive:true});require('fs').writeFileSync('out/a.md','# a\\n\\nb\\n')"] } }] }));
  expect((await loadFlowState(scripted))!.telemetry.unmeteredAttempts).toEqual([]);
});

it("names unknown usage when a recorded-token limit is reached", async () => {
  const dir = await workspace();
  modelRuntime("test-limit-model", { total_tokens: 500 });
  const wf = workflow("test-limit-model", { run_limits: { max_recorded_tokens: 400 } });
  await run(dir, wf);
  const state = (await loadFlowState(dir))!;
  state.telemetry.unmeteredAttempts.push({ unit_key: "draft", reason: "worker_lost", at: new Date().toISOString() });
  const check = checkRunLimits(wf, state);
  expect(check.exceeded).toBe(true);
  expect(check.reason).toMatch(/1 attempt\(s\) with unknown usage are not included/);
});

it("keeps run-wide spend across an operator retry that refreshes a unit's attempt budget", async () => {
  const dir = await workspace();
  modelRuntime("test-failing-model", { total_tokens: 300 }, "worker_error");
  await run(dir, workflow("test-failing-model"));
  const failed = (await loadFlowState(dir))!;
  expect(failed.status).toBe("failed");
  failed.telemetry.unmeteredAttempts.push({ unit_key: "draft", reason: "worker_lost", at: new Date().toISOString() });
  await saveFlowState(dir, failed);

  const retried = await retryFailedFlow(dir);
  // The retry budget is per unit and an operator may refresh it; the record
  // of what the run already spent is not theirs to erase.
  expect(retried.units.draft.attempts).toBe(0);
  expect(retried.telemetry.recordedTokens).toBe(300);
  expect(retried.telemetry.unmeteredAttempts).toHaveLength(1);
});

it("fails a unit that arrives with its retry budget spent by naming the budget, not a stale error", async () => {
  const dir = await workspace();
  modelRuntime("test-budget-model", { total_tokens: 10 });
  const wf = workflow("test-budget-model");
  await run(dir, wf);
  const done = (await loadFlowState(dir))!;
  // As after recovering a lost worker with max_attempts 1.
  done.status = "idle";
  done.units.draft.status = "pending";
  done.units.draft.attempts = 1;
  done.units.draft.rounds = 0;
  done.units.draft.lastError = "operator cancelled Codex";
  await saveFlowState(dir, done);
  await run(dir, wf);
  const failed = (await loadFlowState(dir))!;
  expect(failed.units.draft.status).toBe("failed");
  expect(failed.units.draft.lastError).toMatch(/retry budget exhausted: 1 of 1 .*flow retry/);
});

it("reads the event log up to a torn final record but never treats corruption as empty", async () => {
  const { readEvents } = await import("../src/lib/workflow/state.js");
  const dir = await workspace();
  const events = path.join(dir, ".malaclaw", "flow", "events.jsonl");
  await fs.mkdir(path.dirname(events), { recursive: true });
  const valid = (n: number) => JSON.stringify({ type: "unit_attempt_finished", key: "draft", call_id: `c${n}` });
  await fs.writeFile(events, `${valid(1)}\n${valid(2)}\n{"type":"unit_att`);
  expect((await readEvents(dir)).map((e) => e.call_id)).toEqual(["c1", "c2"]);
  await fs.writeFile(events, `${valid(1)}\nnot json\n${valid(2)}\n`);
  await expect(readEvents(dir)).rejects.toThrow(/corrupt at line 2/);
});
