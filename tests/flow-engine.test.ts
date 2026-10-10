import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow, approveFlow, cancelFlow, recoverOrphanedFlow, getFlowStatus, pauseFlow, resumeFlow, retryFailedFlow, migrateFlow, reopenFlowFrom } from "../src/lib/workflow/engine.js";
import { DryRunRuntime } from "../src/lib/workflow/runtimes/dry-run.js";
import { readEvents, readFlowControl } from "../src/lib/workflow/state.js";
import { acquireLease, readLease } from "../src/lib/workflow/leases.js";
import { acquireFlowLock, releaseFlowLock } from "../src/lib/workflow/lock.js";
import { readFlowFailures } from "../src/lib/workflow/failures.js";
import type { RuntimeHealth, StageRunRequest, StageRunResult, WorkerRuntime } from "../src/lib/workflow/runtimes/base.js";
import { CLI_HARNESS_CAPABILITIES } from "../src/lib/workflow/runtimes/base.js";

const tempDirs: string[] = [];
async function makeWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-eng-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

const simpleWf = WorkflowDef.parse({
  ir_version: 2,
  stages: [
    { id: "plan", owner: "pm", outputs: ["plan.md"], validators: ["required_output_exists"] },
    { id: "build", owner: "tech-lead", inputs: ["plan.md"], outputs: ["result.md"] },
  ],
});

describe("runFlow", () => {
  it("honors a safe-point pause after the active unit and resumes without repeating it", async () => {
    const ws = await makeWorkspace();
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const runtime: WorkerRuntime = {
      // The engine's capability preflight resolves declared runtime IDs from
      // its registry; retain dry-run's ID while replacing execution behavior.
      id: "dry-run",
      capabilities: CLI_HARNESS_CAPABILITIES,
      async checkAvailable(): Promise<RuntimeHealth> { return { available: true, supports_headless: true }; },
      async runStage(req: StageRunRequest): Promise<StageRunResult> {
        started?.();
        await new Promise<void>((resolve) => { release = resolve; });
        for (const output of req.outputs) await fs.writeFile(path.join(req.workspaceDir, output), "done", "utf-8");
        return { outcome: "success", producedFiles: req.outputs };
      },
    };
    const running = runFlow({ workflow: simpleWf, workspaceDir: ws, runtime });
    await startedPromise;
    await pauseFlow(ws);
    release?.();
    const paused = await running;
    expect(paused.status).toBe("paused_by_operator");
    expect(paused.units.plan.status).toBe("succeeded");
    expect(paused.units.build.status).toBe("pending");

    const resumed = await resumeFlow(ws);
    expect(resumed.status).toBe("idle");
    const completed = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(completed.status).toBe("completed");
    const events = await readEvents(ws);
    expect(events.filter((event) => event.type === "unit_started" && event.key === "plan")).toHaveLength(1);
  });

  it("cancels an in-flight abortable worker and leaves its unit pending", async () => {
    const ws = await makeWorkspace();
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const runtime: WorkerRuntime = {
      id: "dry-run",
      capabilities: CLI_HARNESS_CAPABILITIES,
      async checkAvailable(): Promise<RuntimeHealth> { return { available: true, supports_headless: true }; },
      async runStage(req: StageRunRequest): Promise<StageRunResult> {
        started?.();
        return new Promise((resolve) => req.abortSignal?.addEventListener("abort", () =>
          resolve({ outcome: "cancelled", producedFiles: [], message: "cancelled by test" }), { once: true }));
      },
    };
    const running = runFlow({ workflow: simpleWf, workspaceDir: ws, runtime });
    await startedPromise;
    await cancelFlow(ws);
    const cancelled = await running;
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.units.plan.status).toBe("pending");
    await expect(runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() })).rejects.toThrow(/flow resume/i);
  });

  it("recovers an orphaned running unit without resetting completed checkpoints", async () => {
    const ws = await makeWorkspace();
    await fs.mkdir(path.join(ws, ".malaclaw", "flow"), { recursive: true });
    const running = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(running.status).toBe("completed");
    // Model the durable state left by a scheduler crash after the first stage.
    const statePath = path.join(ws, ".malaclaw", "flow", "state.json");
    const state = JSON.parse(await fs.readFile(statePath, "utf-8"));
    state.status = "running";
    state.units.build = { status: "running", attempts: 1, rounds: 0, approvalGranted: false, budgetApproved: false };
    await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
    const recovered = await recoverOrphanedFlow(ws);
    expect(recovered.status).toBe("cancelled");
    expect(recovered.units.plan.status).toBe("succeeded");
    expect(recovered.units.build.status).toBe("pending");
    await resumeFlow(ws);
    const completed = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(completed.status).toBe("completed");
    const events = await readEvents(ws);
    expect(events.filter((event) => event.type === "unit_started" && event.key === "plan")).toHaveLength(1);
    expect(events.filter((event) => event.type === "unit_started" && event.key === "build")).toHaveLength(2);
  });

  it.each(["matching", "different"])("fences the %s interrupted lease during explicit orphan recovery", async identity => {
    const ws = await makeWorkspace();
    await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    const statePath = path.join(ws, ".malaclaw/flow/state.json");
    const state = JSON.parse(await fs.readFile(statePath, "utf8"));
    state.status = "running";
    state.units.build.status = "running";
    state.units.build.invocationId = "interrupted";
    await fs.writeFile(statePath, JSON.stringify(state));
    await acquireLease(ws, "build", "fixture", 60_000, Date.now(), identity === "matching" ? "interrupted" : "new-owner");
    if (identity === "matching") {
      expect((await recoverOrphanedFlow(ws)).units.build.status).toBe("pending");
      expect(await readLease(ws, "build")).toBeNull();
    } else {
      await expect(recoverOrphanedFlow(ws)).rejects.toThrow(/recorded interrupted invocation/);
      expect((await readLease(ws, "build"))?.invocation_id).toBe("new-owner");
      expect(JSON.parse(await fs.readFile(statePath, "utf8")).units.build.status).toBe("running");
    }
  });

  it("refuses orphan recovery while a live coordinator holds the workspace lock", async () => {
    const ws = await makeWorkspace();
    const lock = await acquireFlowLock(ws, "live-coordinator");
    try { await expect(recoverOrphanedFlow(ws)).rejects.toThrow(/locked by live-coordinator/); }
    finally { await releaseFlowLock(ws, lock); }
  });

  it("runs sequential stages to completion and writes artifacts + events", async () => {
    const ws = await makeWorkspace();
    const state = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(state.status).toBe("completed");
    expect(state.units.plan.status).toBe("succeeded");
    expect(state.units.build.status).toBe("succeeded");
    await fs.access(path.join(ws, "plan.md"));
    await fs.access(path.join(ws, "result.md"));
    const events = await readEvents(ws);
    expect(events.some((e) => e.type === "unit_succeeded" && e.key === "plan")).toBe(true);
    expect(events.some((e) => e.type === "flow_completed")).toBe(true);
    const receipt = JSON.parse(await fs.readFile(
      path.join(ws, ".malaclaw", "flow", "artifacts", "plan.json"), "utf-8",
    ));
    expect(receipt).toMatchObject({ version: 2, producer_stage: "plan", producer_attempt: 1 });
    expect(receipt.outputs).toEqual([expect.objectContaining({ path: "plan.md" })]);
  });

  it("persists lifecycle phase transitions independently of unit state", async () => {
    const ws = await makeWorkspace();
    const workflow = WorkflowDef.parse({
      ir_version: 2,
      phase_catalog: [{ id: "specify", title: "Specify" }, { id: "write", title: "Write" }],
      stages: [
        { id: "brief", phase: "specify", owner: "pm", outputs: ["brief.md"] },
        { id: "draft", phase: "write", owner: "writer", inputs: ["brief.md"], outputs: ["draft.md"] },
      ],
    });
    const state = await runFlow({ workflow, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(state.phases).toEqual({ specify: "succeeded", write: "succeeded" });
    expect(state.phaseCatalog).toEqual(workflow.phase_catalog);
    expect(state.units.brief.phase).toBe("specify");
    expect(state.units.draft.phase).toBe("write");
    const events = await readEvents(ws);
    expect(events.filter((event) => event.type === "phase_started").map((event) => event.phase)).toEqual(["specify", "write"]);
    expect(events.filter((event) => event.type === "phase_completed").map((event) => event.phase)).toEqual(["specify", "write"]);
  });

  it("persists prompts per attempt", async () => {
    const ws = await makeWorkspace();
    await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    const prompt = await fs.readFile(
      path.join(ws, ".malaclaw/flow/prompts/plan-attempt1.md"), "utf-8");
    expect(prompt).toContain("Stage: plan");
  });

  it("retries with validator feedback and fails after max attempts", async () => {
    const ws = await makeWorkspace();
    // Outputs are a template the dry-run skips, so the unknown validator
    // fails every attempt and the findings feed the retry prompt.
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [{
        id: "plan", owner: "pm",
        outputs: ["chapters/*.md"],
        validators: ["required_output_exists", "unknown_gate"],
        retry: { max_attempts: 2 },
      }],
    });
    const state = await runFlow({ workflow: wf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(state.status).toBe("failed");
    expect(state.units.plan.status).toBe("failed");
    expect(state.units.plan.attempts).toBe(2);
    const prompt2 = await fs.readFile(
      path.join(ws, ".malaclaw/flow/prompts/plan-attempt2.md"), "utf-8");
    expect(prompt2).toContain("Previous attempt failed");
    expect(prompt2).toContain("unknown_gate");
  });

  it("rejects an unchanged artifact left by an earlier attempt", async () => {
    const ws = await makeWorkspace();
    await fs.writeFile(path.join(ws, "plan.md"), "stale plan", "utf-8");
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [{
        id: "plan", owner: "pm", outputs: ["plan.md"],
        validators: ["required_output_exists"], retry: { max_attempts: 2 },
      }],
    });
    const noOp: WorkerRuntime = {
      id: "dry-run", capabilities: CLI_HARNESS_CAPABILITIES,
      async checkAvailable() { return { available: true, supports_headless: true }; },
      async runStage() { return { outcome: "success", producedFiles: ["plan.md"] }; },
    };
    const state = await runFlow({ workflow: wf, workspaceDir: ws, runtime: noOp });
    expect(state.status).toBe("failed");
    expect(state.units.plan.lastError).toContain("stale_attempt_output");
    const failures = await readFlowFailures(ws);
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatchObject({
      stage: "plan", failure_class: "llm_contract", code: "stale_attempt_output", recoverable: true,
    });
    expect(failures[1].recoverable).toBe(false);
  });

  it("accepts a focused repair when at least one owned output is refreshed", async () => {
    const ws = await makeWorkspace();
    await fs.writeFile(path.join(ws, "abstract.md"), "already valid", "utf-8");
    await fs.writeFile(path.join(ws, "chapter.md"), "needs repair", "utf-8");
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [{
        id: "repair", owner: "author",
        outputs: ["abstract.md", "chapter.md"],
        validators: ["required_output_exists"], retry: { max_attempts: 1 },
      }],
    });
    const focusedRepair: WorkerRuntime = {
      id: "dry-run", capabilities: CLI_HARNESS_CAPABILITIES,
      async checkAvailable() { return { available: true, supports_headless: true }; },
      async runStage() {
        await fs.writeFile(path.join(ws, "chapter.md"), "repaired chapter with new evidence", "utf-8");
        return { outcome: "success", producedFiles: ["chapter.md"] };
      },
    };
    const state = await runFlow({ workflow: wf, workspaceDir: ws, runtime: focusedRepair });
    expect(state.status).toBe("completed");
    expect(state.units.repair.status).toBe("succeeded");
  });

  it("classifies an unexpected runtime throw and preserves an actionable record", async () => {
    const ws = await makeWorkspace();
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [{ id: "plan", owner: "pm", outputs: ["plan.md"], retry: { max_attempts: 1 } }],
    });
    const throwing: WorkerRuntime = {
      id: "dry-run", capabilities: CLI_HARNESS_CAPABILITIES,
      async checkAvailable() { return { available: true, supports_headless: true }; },
      async runStage() { throw new Error("simulated adapter crash"); },
    };
    const state = await runFlow({ workflow: wf, workspaceDir: ws, runtime: throwing });
    expect(state.status).toBe("failed");
    const failures = await readFlowFailures(ws);
    expect(failures).toEqual([
      expect.objectContaining({
        stage: "plan", failure_class: "unknown", code: "runtime_threw",
        message: "simulated adapter crash", recoverable: true,
      }),
    ]);
  });

  it("fails before provider spend when a required upstream input is missing", async () => {
    const ws = await makeWorkspace();
    const workflow = WorkflowDef.parse({
      ir_version: 2,
      stages: [{ id: "draft", owner: "writer", inputs: ["evidence/packet.json"], outputs: ["draft.md"] }],
    });
    let calls = 0;
    const runtime: WorkerRuntime = {
      id: "dry-run", capabilities: CLI_HARNESS_CAPABILITIES,
      async checkAvailable() { return { available: true, supports_headless: true }; },
      async runStage() { calls += 1; return { outcome: "success", producedFiles: ["draft.md"] }; },
    };
    const state = await runFlow({ workflow, workspaceDir: ws, runtime });
    expect(state.status).toBe("failed");
    expect(calls).toBe(0);
    expect(await readFlowFailures(ws)).toEqual([
      expect.objectContaining({
        stage: "draft", failure_class: "deterministic_contract", code: "missing_required_input",
      }),
    ]);
  });

  it("explicitly retries failed units without resetting completed work", async () => {
    const ws = await makeWorkspace();
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [
        { id: "plan", owner: "pm", outputs: ["plan.md"] },
        { id: "build", owner: "pm", inputs: ["plan.md"], outputs: ["result.md"], retry: { max_attempts: 1 } },
      ],
    });
    const failed = await runFlow({
      workflow: wf, workspaceDir: ws,
      runtime: new DryRunRuntime({ outcomes: { build: ["worker_error"] } }),
    });
    expect(failed.status).toBe("failed");
    expect(failed.units.plan.status).toBe("succeeded");
    expect(failed.units.build.status).toBe("failed");

    const reset = await retryFailedFlow(ws);
    expect(reset.status).toBe("idle");
    expect(reset.units.plan.status).toBe("succeeded");
    expect(reset.units.build).toMatchObject({ status: "pending", attempts: 0 });

    const completed = await runFlow({ workflow: wf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(completed.status).toBe("completed");
    const events = await readEvents(ws);
    expect(events.filter((event) => event.type === "unit_started" && event.key === "plan")).toHaveLength(1);
    expect(events.some((event) => event.type === "flow_retry_requested")).toBe(true);
  });

  it("migrates an additive workflow update without resetting completed units", async () => {
    const ws = await makeWorkspace();
    const completed = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(completed.status).toBe("completed");
    const expanded = WorkflowDef.parse({
      ir_version: 2,
      stages: [...simpleWf.stages, { id: "final_validate", owner: "pm", inputs: ["result.md"], outputs: ["validation.md"] }],
    });
    const migrated = await migrateFlow(ws, expanded);
    expect(migrated.status).toBe("idle");
    expect(migrated.units.plan.status).toBe("succeeded");
    expect(migrated.units.final_validate.status).toBe("pending");

    const resumed = await runFlow({ workflow: expanded, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(resumed.status).toBe("completed");
    await fs.access(path.join(ws, "validation.md"));
    const events = await readEvents(ws);
    expect(events.some((event) => event.type === "flow_migrated")).toBe(true);
  });

  it("refuses to start under a changed IR version without an explicit reset", async () => {
    const ws = await makeWorkspace();
    await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });

    // State recorded under one generation, manifest now declaring another. The
    // schema pins the literal, so the drifting version is built directly.
    const bumped = { ...simpleWf, ir_version: 3 } as unknown as typeof simpleWf;
    await expect(runFlow({ workflow: bumped, workspaceDir: ws, runtime: new DryRunRuntime() }))
      .rejects.toThrow(/workflow IR version 2.*ir_version: 3/s);

    // reset is the documented escape hatch, and it re-runs the graph cleanly.
    const fresh = await runFlow({ workflow: bumped, workspaceDir: ws, runtime: new DryRunRuntime(), reset: true });
    expect(fresh.status).toBe("completed");
    // Reset re-records state under whatever the manifest now declares.
    expect(fresh.irVersion).toBe(3);
  });

  it("refuses to migrate across IR versions", async () => {
    const ws = await makeWorkspace();
    await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    // A future IR generation this engine does not execute. WorkflowDef pins the
    // literal, so the object is built directly: the point is the engine's
    // refusal to migrate, not the schema's refusal to parse.
    const bumped = { ...simpleWf, ir_version: 3,
      stages: [...simpleWf.stages, { id: "final_validate", owner: "pm", outputs: [], validators: [] }],
    } as unknown as typeof simpleWf;
    await expect(migrateFlow(ws, bumped)).rejects.toThrow(/Cannot migrate across workflow IR versions/);
  });

  it("reopens a selected top-level stage and downstream work only", async () => {
    const ws = await makeWorkspace();
    await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    const reopened = await reopenFlowFrom(ws, simpleWf, "build");
    expect(reopened.units.plan.status).toBe("succeeded");
    expect(reopened.units.build.status).toBe("pending");

    const completed = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(completed.status).toBe("completed");
    const events = await readEvents(ws);
    expect(events.filter((event) => event.type === "unit_started" && event.key === "plan")).toHaveLength(1);
    expect(events.filter((event) => event.type === "unit_started" && event.key === "build")).toHaveLength(2);
    expect(events.some((event) => event.type === "flow_reopened" && event.from_stage === "build")).toBe(true);
  });

  it("pauses at an approval gate, then resumes after approveFlow", async () => {
    const ws = await makeWorkspace();
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [
        { id: "outline", owner: "pm", outputs: ["outline.md"], requires_human_approval: true },
        { id: "draft", owner: "pm", outputs: ["draft.md"] },
      ],
    });
    const runtime = new DryRunRuntime();
    const paused = await runFlow({ workflow: wf, workspaceDir: ws, runtime });
    expect(paused.status).toBe("paused_for_approval");
    expect(paused.pendingApprovals).toHaveLength(1);
    expect(paused.units.draft.status).toBe("pending");

    await approveFlow(ws, paused.pendingApprovals[0].id);
    const resumed = await runFlow({ workflow: wf, workspaceDir: ws, runtime });
    expect(resumed.status).toBe("completed");
    expect(resumed.units.draft.status).toBe("succeeded");
  });

  it("backs off and retries on rate_limited without consuming attempts", async () => {
    const ws = await makeWorkspace();
    const runtime = new DryRunRuntime({ outcomes: { plan: ["rate_limited", "rate_limited", "success"] } });
    const state = await runFlow({
      workflow: simpleWf, workspaceDir: ws, runtime, backoffMs: 0,
    });
    expect(state.status).toBe("completed");
    expect(state.units.plan.attempts).toBe(1);
  });

  it("pauses with a blocker report on quota_exhausted", async () => {
    const ws = await makeWorkspace();
    const runtime = new DryRunRuntime({ outcomes: { plan: ["quota_exhausted"] } });
    const state = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime });
    expect(state.status).toBe("paused_blocker");
    expect(state.units.plan.status).toBe("pending");
    const blocker = await fs.readFile(path.join(ws, "reports/plan-blocker.md"), "utf-8");
    expect(blocker).toContain("quota_exhausted");
  });

  it("resumes from saved state after interruption (blocker cleared)", async () => {
    const ws = await makeWorkspace();
    const first = new DryRunRuntime({ outcomes: { build: ["quota_exhausted"] } });
    const paused = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: first });
    expect(paused.status).toBe("paused_blocker");
    expect(paused.units.plan.status).toBe("succeeded");

    const second = new DryRunRuntime();
    const resumed = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: second });
    expect(resumed.status).toBe("completed");
    // plan was NOT re-run on resume
    const events = await readEvents(ws);
    const planRuns = events.filter((e) => e.type === "unit_started" && e.key === "plan");
    expect(planRuns).toHaveLength(1);
  });

  it("checkpoints existing outputs before overwriting", async () => {
    const ws = await makeWorkspace();
    await fs.writeFile(path.join(ws, "plan.md"), "precious human draft", "utf-8");
    await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    const checkpoints = await fs.readdir(path.join(ws, ".malaclaw/flow/checkpoints"));
    expect(checkpoints.length).toBeGreaterThanOrEqual(1);
    const saved = await fs.readFile(
      path.join(ws, ".malaclaw/flow/checkpoints", checkpoints[0], "plan.md"), "utf-8");
    expect(saved).toBe("precious human draft");
  });

  it("rejects a stale state hash unless reset is passed", async () => {
    const ws = await makeWorkspace();
    await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    const changed = WorkflowDef.parse({
      ir_version: 2,
      stages: [{ id: "plan", owner: "pm", outputs: ["plan.md"] }],
    });
    await expect(
      runFlow({ workflow: changed, workspaceDir: ws, runtime: new DryRunRuntime() }),
    ).rejects.toThrow(/changed|reset/i);
    expect(await readFlowFailures(ws)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        stage: "flow", failure_class: "operator_state", code: "flow_state_conflict",
      }),
    ]));
    const state = await runFlow({
      workflow: changed, workspaceDir: ws, runtime: new DryRunRuntime(), reset: true,
    });
    expect(state.status).toBe("completed");
  });

  it("resets same-hash completed state when explicitly requested", async () => {
    const ws = await makeWorkspace();
    const first = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(first.units.plan.attempts).toBe(1);
    const reset = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime(), reset: true });
    expect(reset.status).toBe("completed");
    // A fresh state has one new attempt rather than returning the old state.
    expect(reset.units.plan.attempts).toBe(1);
    const events = await readEvents(ws);
    expect(events.filter((event) => event.type === "flow_initialized")).toHaveLength(2);
  });

  it("clears a durable cancellation request before resetting the graph", async () => {
    const ws = await makeWorkspace();
    await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    await cancelFlow(ws);
    expect(await readFlowControl(ws)).toMatchObject({ action: "cancel" });

    const reset = await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime(), reset: true });
    expect(reset.status).toBe("completed");
    expect(await readFlowControl(ws)).toBeNull();
  });

  it("runs a foreach stage after a producer emits an item artifact", async () => {
    const ws = await makeWorkspace();
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [
        { id: "outline", owner: "pm", outputs: ["outline.json"] },
        {
          type: "foreach", id: "items", foreach: "outline.sections",
          steps: [{ id: "draft", owner: "pm", outputs: ["chapters/{{item.id}}.md"] }],
        },
      ],
    });
    const state = await runFlow({ workflow: wf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(state.status).toBe("completed");
    expect(state.units["items.draft[section-1]"].status).toBe("succeeded");
  });

  it("dispatches a stage to the script runtime when requested", async () => {
    const ws = await makeWorkspace();
    const script = path.join(ws, "write-plan.mjs");
    await fs.writeFile(script, "import fs from 'node:fs/promises'; await fs.writeFile('plan.md', '# plan');\n", "utf-8");
    const wf = WorkflowDef.parse({
      ir_version: 2,
      stages: [
        {
          id: "plan",
          owner: "pm",
          runtime: "script",
          command: { cmd: process.execPath, args: [script] },
          outputs: ["plan.md"],
          validators: ["required_output_exists", "non_empty_markdown"],
        },
        { id: "build", owner: "pm", inputs: ["plan.md"], outputs: ["result.md"] },
      ],
    });

    const state = await runFlow({ workflow: wf, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(state.status).toBe("completed");
    expect(state.units.plan.actualRuntime).toBe("script");
    expect(await fs.readFile(path.join(ws, "plan.md"), "utf-8")).toBe("# plan");
    expect(state.units.build.actualRuntime).toBe("dry-run");
  });
});

describe("getFlowStatus", () => {
  it("returns null before any run and state after", async () => {
    const ws = await makeWorkspace();
    expect(await getFlowStatus(ws)).toBeNull();
    await runFlow({ workflow: simpleWf, workspaceDir: ws, runtime: new DryRunRuntime() });
    const status = await getFlowStatus(ws);
    expect(status?.status).toBe("completed");
  });
});
