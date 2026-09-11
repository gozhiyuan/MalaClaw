import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { loadFlowState } from "../src/lib/workflow/state.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const D = "a".repeat(64);

async function workspace(plan: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-dispatch-"));
  dirs.push(dir);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.mkdir(path.join(dir, "reviews"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "a.ts"), "export const a = 1;\n", "utf-8");
  await fs.writeFile(path.join(dir, "reviews", "findings.json"), JSON.stringify(plan), "utf-8");
  return dir;
}

const run = (dir: string, wf: WorkflowDef) =>
  runFlow({ workflow: wf, workspaceDir: dir, runtime: new ScriptRuntime() }).catch(() => {});

async function events(dir: string): Promise<Array<Record<string, unknown>>> {
  const raw = await fs.readFile(path.join(dir, ".malaclaw", "flow", "events.jsonl"), "utf-8").catch(() => "");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const finding = { id: "f1", severity: "major" as const, summary: "coverage is low" };
const repairAction = {
  id: "repair", owner: "eng", kind: "mutation", runtime: "script",
  reads: ["src/**"], writes: ["src/a.ts"], owns: ["src/**"], outputs: ["src/a.ts"],
  evaluate_with: ["measure"],
  acceptance: [{ kind: "metric", metric: "coverage", scope_key: "", operator: "at_least",
                 target: 0.9, tolerance: 1e-6, direction: "maximize" }],
  command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','repaired')"] },
};
const measurement = {
  id: "measure", owner: "ci", kind: "measurement", runtime: "script",
  reads: ["src/**"], writes_observations: ["coverage"], outputs: ["reports/m.json"],
  command: { cmd: "node", args: ["-e",
    `const fs=require("fs");` +
    `const done=fs.readFileSync("src/a.ts","utf-8").includes("repaired");` +
    `fs.mkdirSync("reports",{recursive:true});` +
    `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[` +
    `{metric:"coverage",scope_key:"",status:"measured",value:done?0.95:0.4,` +
    `evaluator:"e",evaluator_digest:"${D}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`] },
};

describe("action dispatch", () => {
  it("runs a dispatched action under its own contract", async () => {
    const dir = await workspace({ version: 1, findings: [finding],
      actions: [{ id: "a1", tool: "repair", finding_ids: ["f1"], rationale: "raise coverage" }] });
    const wf = WorkflowDef.parse({ ir_version: 2,
      tool_catalog: [repairAction],
      stages: [
        { type: "action_dispatch", id: "improve", owner: "pm", plan_path: "reviews/findings.json" },
        measurement,
      ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    const unit = state!.units["improve.repair[a1]"];
    // The materialized action carries the catalog entry's contract: it is
    // judged, not merely executed.
    expect(unit?.contractOutcome).toBe("accepted");
    expect(unit?.committedEffects).toEqual(["src/a.ts"]);
    expect(state?.units.improve.status).toBe("succeeded");
  });

  it("refuses a plan that exceeds an action's max_invocations", async () => {
    const dir = await workspace({ version: 1, findings: [finding], actions: [
      { id: "a1", tool: "repair", finding_ids: ["f1"], rationale: "once" },
      { id: "a2", tool: "repair", finding_ids: ["f1"], rationale: "twice" },
    ] });
    const wf = WorkflowDef.parse({ ir_version: 2,
      tool_catalog: [{ ...repairAction, max_invocations: 1 }],
      stages: [
        { type: "action_dispatch", id: "improve", owner: "pm", plan_path: "reviews/findings.json" },
        measurement,
      ] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    expect(state?.units.improve.status).toBe("failed");
    // Refused before anything was spent.
    expect(state?.units["improve.repair[a1]"]).toBeUndefined();
    expect(state?.units.improve.lastError).toMatch(/max_invocations/);
  });

  it("rejects a repeated strategy against an unmoved objective before dispatching it", async () => {
    const dir = await workspace({ version: 1, findings: [finding],
      actions: [{ id: "a1", tool: "repair", finding_ids: ["f1"], rationale: "raise coverage" }] });
    const wf = WorkflowDef.parse({ ir_version: 2,
      tool_catalog: [{ ...repairAction,
        // Never reaches the target, so the first attempt records the strategy
        // against an objective that did not move.
        command: { cmd: "node", args: ["-e", "require('fs').writeFileSync('src/a.ts','attempted')"] } }],
      stages: [
        { type: "action_dispatch", id: "improve", owner: "pm", plan_path: "reviews/findings.json" },
        measurement,
      ] });
    await run(dir, wf);
    const state = await loadFlowState(dir)!;
    const key = "improve.repair[a1]";
    expect(state!.units[key]?.contractOutcome).toBe("unmet");
    // Resume as an operator would: the block cleared, the unit put back.
    // Clearing the block is not permission to repeat the strategy.
    state!.blocks = [];
    state!.units[key]!.status = "pending";
    state!.units[key]!.attempts = 0;
    delete state!.units[key]!.correctiveGate;
    state!.units.improve.status = "pending";
    state!.status = "idle";
    const { saveFlowState } = await import("../src/lib/workflow/state.js");
    await saveFlowState(dir, state!);
    await run(dir, wf);
    const after = await loadFlowState(dir);
    expect(after?.units[key]?.contractOutcome).toBe("repeated_strategy");
    expect((await events(dir)).some((e) => e.type === "unit_repeated_strategy")).toBe(true);
  });

  it("leaves a recoverable failure as durable state and continues independent actions", async () => {
    const dir = await workspace({ version: 1, findings: [finding], actions: [
      { id: "a1", tool: "flaky", finding_ids: ["f1"], rationale: "times out" },
      { id: "a2", tool: "steady", finding_ids: ["f1"], rationale: "independent" },
    ] });
    const wf = WorkflowDef.parse({ ir_version: 2,
      // The unit timeout is what makes the failure recoverable-class: the
      // action ran out of wall clock, it did not produce the wrong thing.
      run_limits: { max_unit_minutes: 0.02 },
      tool_catalog: [
        // A declared timeout the runtime enforces: the recoverable class, as
        // opposed to a worker that simply produced the wrong thing.
        { id: "flaky", owner: "eng", runtime: "script", outputs: ["reports/flaky.md"],
          retry: { max_attempts: 1 },
          command: { cmd: "node", args: ["-e", "const t=Date.now()+3000;while(Date.now()<t);"] } },
        { id: "steady", owner: "eng", runtime: "script", outputs: ["reports/steady.md"],
          command: { cmd: "node", args: ["-e",
            `const fs=require("fs");fs.mkdirSync("reports",{recursive:true});fs.writeFileSync("reports/steady.md","ok")`] } },
      ],
      stages: [{ type: "action_dispatch", id: "improve", owner: "pm",
        plan_path: "reviews/findings.json", continue_on_recoverable_failure: true }] });
    await run(dir, wf);
    const state = await loadFlowState(dir);
    // The failed action stays failed — durable state an operator can retry —
    // and the independent one still ran.
    expect(state?.units["improve.flaky[a1]"]?.status).toBe("failed");
    expect(state?.units["improve.steady[a2]"]?.status).toBe("succeeded");
    const report = JSON.parse(await fs.readFile(path.join(dir, "reports", "action-dispatch.json"), "utf-8"));
    expect(report.status).toBe("partial_failure");
    expect(report.executions.find((e: { id: string }) => e.id === "a1").status).toBe("failed_recoverable");
  });
});
