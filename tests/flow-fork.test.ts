import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { forkFlow, reopenFlowFrom, runFlow } from "../src/lib/workflow/engine.js";
import { DryRunRuntime } from "../src/lib/workflow/runtimes/dry-run.js";
import { loadFlowState, readEvents, flowDir } from "../src/lib/workflow/state.js";
import {
  buildCheckpointIndex,
  partitionAtStage,
  stageIdOf,
} from "../src/lib/workflow/checkpoint-index.js";

const tempDirs: string[] = [];
async function makeWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-fork-"));
  tempDirs.push(dir);
  await fs.writeFile(path.join(dir, "malaclaw.yaml"), "version: 1\n", "utf-8");
  await fs.writeFile(path.join(dir, "brief.md"), "# Brief\n", "utf-8");
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

const workflow = WorkflowDef.parse({
  ir_version: 2,
  external_inputs: ["brief.md"],
  stages: [
    { id: "plan", owner: "pm", inputs: ["brief.md"], outputs: ["plan.md"] },
    { id: "draft", owner: "writer", inputs: ["plan.md"], outputs: ["draft.md"] },
    { id: "review", owner: "reviewer", inputs: ["draft.md"], outputs: ["review.md"] },
  ],
});

async function completedRun(): Promise<string> {
  const ws = await makeWorkspace();
  const state = await runFlow({ workflow, workspaceDir: ws, runtime: new DryRunRuntime() });
  expect(state.status).toBe("completed");
  return ws;
}

describe("checkpoint index", () => {
  it("derives the top-level stage from any unit key shape", () => {
    expect(stageIdOf("plan")).toBe("plan");
    expect(stageIdOf("draft_sections.draft[s1]")).toBe("draft_sections");
    expect(stageIdOf("quality_loop-r2-review")).toBe("quality_loop");
  });

  it("records only completed and skipped units", async () => {
    const ws = await completedRun();
    const index = buildCheckpointIndex(workflow, (await loadFlowState(ws))!);
    expect(index.entries.map((e) => e.unitKey)).toEqual(["draft", "plan", "review"]);
    expect(index.entries.every((e) => e.status === "succeeded")).toBe(true);
  });

  it("partitions at a stage the same way reopen does", () => {
    expect(partitionAtStage(workflow, "draft")).toEqual({
      preserved: ["plan"],
      reset: ["draft", "review"],
    });
    expect(() => partitionAtStage(workflow, "nope")).toThrow(/Unknown top-level stage/);
  });
});

describe("forkFlow", () => {
  it("materializes an independent workspace carrying earlier artifacts", async () => {
    const ws = await completedRun();
    const result = await forkFlow(ws, workflow, {
      fromStage: "draft", name: "try-claude", target: "../fork-a",
    });
    tempDirs.push(result.target);

    // Carries the external input and the preserved stage's output, not the
    // artifacts of the stages being redone.
    expect(result.carriedArtifacts).toEqual(["brief.md", "plan.md"]);
    await fs.access(path.join(result.target, "plan.md"));
    await fs.access(path.join(result.target, "malaclaw.yaml"));
    await expect(fs.access(path.join(result.target, "draft.md"))).rejects.toThrow();
  });

  it("leaves the source run completely unchanged", async () => {
    const ws = await completedRun();
    const before = JSON.stringify(await loadFlowState(ws));

    const result = await forkFlow(ws, workflow, { fromStage: "draft", name: "b", target: "../fork-b" });
    tempDirs.push(result.target);

    const after = await loadFlowState(ws);
    expect(after!.status).toBe("completed");
    expect(after!.units.draft.status).toBe("succeeded");
    expect(after!.branch).toBeUndefined();
    // Only updatedAt may move; unit records must be untouched.
    expect(JSON.parse(before).units).toEqual(after!.units);
    // The source's own artifacts survive.
    await fs.access(path.join(ws, "draft.md"));
  });

  it("resets the fork stage and everything after it", async () => {
    const ws = await completedRun();
    const result = await forkFlow(ws, workflow, { fromStage: "draft", name: "c", target: "../fork-c" });
    tempDirs.push(result.target);

    const forked = (await loadFlowState(result.target))!;
    expect(forked.units.plan.status).toBe("succeeded");
    expect(forked.units.draft.status).toBe("pending");
    expect(forked.units.review.status).toBe("pending");
    expect(result.resetStages).toEqual(["draft", "review"]);
  });

  it("records provenance identifying the parent", async () => {
    const ws = await completedRun();
    const result = await forkFlow(ws, workflow, { fromStage: "draft", name: "try-claude", target: "../fork-d" });
    tempDirs.push(result.target);

    const forked = (await loadFlowState(result.target))!;
    expect(forked.branch).toMatchObject({
      name: "try-claude",
      parent_workspace: path.resolve(ws),
      parent_workflow_hash: forked.workflowHash,
      forked_from_stage: "draft",
    });
    expect(Date.parse(forked.branch!.forked_at)).not.toBeNaN();
  });

  it("writes a checkpoint index into the fork", async () => {
    const ws = await completedRun();
    const result = await forkFlow(ws, workflow, { fromStage: "draft", name: "e", target: "../fork-e" });
    tempDirs.push(result.target);

    const raw = await fs.readFile(path.join(flowDir(result.target), "checkpoint-index.json"), "utf-8");
    expect(JSON.parse(raw)).toMatchObject({ version: 1, workflowHash: expect.any(String) });
  });

  it("logs the fork on both sides", async () => {
    const ws = await completedRun();
    const result = await forkFlow(ws, workflow, { fromStage: "draft", name: "f", target: "../fork-f" });
    tempDirs.push(result.target);

    expect((await readEvents(result.target)).some((e) => e.type === "flow_forked")).toBe(true);
    // The parent's log must show it was forked, or the relationship is only
    // visible from the child.
    expect((await readEvents(ws)).some((e) => e.type === "flow_fork_created" && e.branch === "f")).toBe(true);
  });

  it("does not inherit the parent's spend", async () => {
    // Inheriting telemetry would make the fork's run limits fire against work
    // it never performed.
    const ws = await completedRun();
    const result = await forkFlow(ws, workflow, { fromStage: "draft", name: "g", target: "../fork-g" });
    tempDirs.push(result.target);
    expect((await loadFlowState(result.target))!.telemetry).toEqual({ recordedTokens: 0, activeMs: 0, unmeteredAttempts: [], meteredCalls: [] });
  });

  it("runs to completion in the fork, with a different runtime", async () => {
    const ws = await completedRun();
    const result = await forkFlow(ws, workflow, { fromStage: "draft", name: "h", target: "../fork-h" });
    tempDirs.push(result.target);

    const rerun = await runFlow({
      workflow,
      workspaceDir: result.target,
      runtime: new DryRunRuntime({ fixtures: { "draft.md": "# forked draft\n" } }),
    });
    expect(rerun.status).toBe("completed");
    expect(await fs.readFile(path.join(result.target, "draft.md"), "utf-8")).toBe("# forked draft\n");
    // And the source still has its own version.
    expect(await fs.readFile(path.join(ws, "draft.md"), "utf-8")).not.toBe("# forked draft\n");
  });

  it("is distinct from reopen: reopen mutates in place, fork does not", async () => {
    const ws = await completedRun();
    const fork = await forkFlow(ws, workflow, { fromStage: "draft", name: "i", target: "../fork-i" });
    tempDirs.push(fork.target);
    expect((await loadFlowState(ws))!.units.draft.status).toBe("succeeded");

    await reopenFlowFrom(ws, workflow, "draft");
    expect((await loadFlowState(ws))!.units.draft.status).toBe("pending");
    // The fork is unaffected by the parent's reopen.
    expect((await loadFlowState(fork.target))!.units.plan.status).toBe("succeeded");
  });
});

describe("forkFlow guardrails", () => {
  it("refuses a target that already contains a flow", async () => {
    const ws = await completedRun();
    const first = await forkFlow(ws, workflow, { fromStage: "draft", name: "j", target: "../fork-j" });
    tempDirs.push(first.target);
    await expect(forkFlow(ws, workflow, { fromStage: "draft", name: "j2", target: "../fork-j" }))
      .rejects.toThrow(/already contains flow state/);
  });

  it("refuses to fork onto itself", async () => {
    const ws = await completedRun();
    await expect(forkFlow(ws, workflow, { fromStage: "draft", name: "k", target: "." }))
      .rejects.toThrow(/different directory/);
  });

  it("refuses an unknown stage and an unsafe branch name", async () => {
    const ws = await completedRun();
    await expect(forkFlow(ws, workflow, { fromStage: "nope", name: "k", target: "../x" }))
      .rejects.toThrow(/Unknown top-level stage/);
    await expect(forkFlow(ws, workflow, { fromStage: "draft", name: "../evil", target: "../y" }))
      .rejects.toThrow(/must start alphanumeric/);
  });

  it("refuses when the workflow changed since the run started", async () => {
    const ws = await completedRun();
    const changed = WorkflowDef.parse({
      ir_version: 2,
      external_inputs: ["brief.md"],
      stages: [...workflow.stages, { id: "publish", owner: "pm", outputs: ["out.md"] }],
    });
    await expect(forkFlow(ws, changed, { fromStage: "draft", name: "m", target: "../fork-m" }))
      .rejects.toThrow(/Workflow definition changed/);
  });

  it("refuses to fork a running flow", async () => {
    const ws = await completedRun();
    const state = (await loadFlowState(ws))!;
    state.status = "running";
    const { saveFlowState } = await import("../src/lib/workflow/state.js");
    await saveFlowState(ws, state);
    await expect(forkFlow(ws, workflow, { fromStage: "draft", name: "n", target: "../fork-n" }))
      .rejects.toThrow(/Cannot fork a running flow/);
  });
});
