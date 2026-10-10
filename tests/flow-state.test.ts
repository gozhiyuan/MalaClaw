import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import {
  initFlowState,
  createInitialFlowState,
  loadFlowState,
  saveFlowState,
  appendEvent,
  readEvents,
  workflowHash,
  flowDir,
} from "../src/lib/workflow/state.js";
import { computePin, pinDigest } from "../src/lib/workflow/pinning.js";

const tempDirs: string[] = [];
async function makeWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-flow-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

const wf = WorkflowDef.parse({
  ir_version: 2,
  stages: [
    { id: "plan", owner: "pm", outputs: ["plan.md"] },
    { id: "build", owner: "tech-lead", inputs: ["plan.md"], requires_human_approval: true },
  ],
});

describe("flow state", () => {
  it("constructs a complete pinned identity before persistence", () => {
    const pin = computePin(wf, { model_profile: "fixture", evaluator_configuration: "fixture" });
    const state = createInitialFlowState(wf, pin, "2026-10-10T00:00:00Z");
    expect(state.generation).toBe(0);
    expect(state.runPin).toEqual(pin);
    expect(state.pinDigest).toBe(pinDigest(pin));
    expect(state.workflowHash).toBe(pin.manifest_digest);
    expect(state.updatedAt).toBe("2026-10-10T00:00:00Z");
    expect(state.units.plan.status).toBe("pending");
  });

  it.each(["ir", "manifest"])("rejects an initial pin with a different %s identity", dimension => {
    const pin = computePin(wf, { model_profile: "fixture", evaluator_configuration: "fixture" });
    const wrong = dimension === "ir" ? { ...pin, ir_version: 1 } : { ...pin, manifest_digest: "other" };
    expect(() => createInitialFlowState(wf, wrong)).toThrow(/does not match/);
  });

  it("initializes one pending unit per sequential stage", async () => {
    const ws = await makeWorkspace();
    const state = await initFlowState(wf, ws);
    expect(state.status).toBe("idle");
    expect(Object.keys(state.units)).toEqual(["plan", "build"]);
    expect(state.units.plan.status).toBe("pending");
    expect(state.workflowHash).toBe(workflowHash(wf));
  });

  it("round-trips through save/load", async () => {
    const ws = await makeWorkspace();
    const state = await initFlowState(wf, ws);
    state.units.plan.status = "succeeded";
    state.status = "running";
    await saveFlowState(ws, state);
    const loaded = await loadFlowState(ws);
    expect(loaded?.units.plan.status).toBe("succeeded");
    expect(loaded?.status).toBe("running");
    expect((await fs.readdir(flowDir(ws))).filter((entry) => entry.includes(".tmp-"))).toEqual([]);
  });

  it("returns null when no state exists", async () => {
    const ws = await makeWorkspace();
    expect(await loadFlowState(ws)).toBeNull();
  });

  it("changes hash when the workflow changes", () => {
    const wf2 = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "plan", owner: "pm" }] });
    expect(workflowHash(wf)).not.toBe(workflowHash(wf2));
  });

  it("appends and reads events", async () => {
    const ws = await makeWorkspace();
    await initFlowState(wf, ws);
    await appendEvent(ws, { type: "unit_started", key: "plan" });
    await appendEvent(ws, { type: "unit_succeeded", key: "plan" });
    const events = await readEvents(ws);
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe("unit_started");
    expect(events[0].ts).toBeTruthy();
  });

  it("keeps state under .malaclaw/flow/", async () => {
    const ws = await makeWorkspace();
    await initFlowState(wf, ws);
    const stat = await fs.stat(path.join(flowDir(ws), "state.json"));
    expect(stat.isFile()).toBe(true);
  });

  it("persists foreach item expansions", async () => {
    const ws = await makeWorkspace();
    const state = await initFlowState(wf, ws);
    state.foreachItems.draft_sections = ["s1", "s2"];
    await saveFlowState(ws, state);
    const loaded = await loadFlowState(ws);
    expect(loaded?.foreachItems.draft_sections).toEqual(["s1", "s2"]);
  });
});

describe("workflow IR version", () => {
  it("requires the manifest to declare it", () => {
    // It used to default to 1. Under v2 that silence would let a manifest with
    // no effect declarations run as though it had declared none deliberately.
    expect(() => WorkflowDef.parse({ stages: [{ id: "plan", owner: "pm" }] })).toThrow();
    expect(WorkflowDef.parse({ ir_version: 2, stages: [{ id: "plan", owner: "pm" }] }).ir_version).toBe(2);
  });

  it("records the manifest IR version in flow state", async () => {
    const ws = await makeWorkspace();
    const state = await initFlowState(WorkflowDef.parse({ ir_version: 2, stages: [{ id: "plan", owner: "pm" }] }), ws);
    expect(state.irVersion).toBe(2);
    expect((await loadFlowState(ws))?.irVersion).toBe(2);
  });

  it("initializes declared lifecycle phases", async () => {
    const ws = await makeWorkspace();
    const workflow = WorkflowDef.parse({
      ir_version: 2,
      phase_catalog: [
        { id: "specify", title: "Specify", description: "Define the work." },
        { id: "write", title: "Write" },
      ],
      stages: [
      { id: "plan", phase: "specify", owner: "pm" },
      { id: "draft", phase: "write", owner: "writer" },
    ] });
    const state = await initFlowState(workflow, ws);
    expect(state.phases).toEqual({ specify: "pending", write: "pending" });
    expect(state.phaseCatalog).toEqual(workflow.phase_catalog);
    expect(state.units.plan.phase).toBe("specify");
    expect(state.units.draft.phase).toBe("write");
  });

  it("rejects a stage phase missing from a declared phase catalog", () => {
    expect(() => WorkflowDef.parse({
      ir_version: 2,
      phase_catalog: [{ id: "write", title: "Write" }],
      stages: [{ id: "plan", phase: "specify", owner: "pm" }],
    })).toThrow(/Unknown phase/);
  });

  it("reads a state file written before the field existed as v1, so the engine can report the migration", async () => {
    const ws = await makeWorkspace();
    await initFlowState(wf, ws);
    // Simulate a pre-existing state.json by stripping the new field.
    const statePath = path.join(flowDir(ws), "state.json");
    const raw = JSON.parse(await fs.readFile(statePath, "utf-8")) as Record<string, unknown>;
    delete raw.irVersion;
    await fs.writeFile(statePath, JSON.stringify(raw, null, 2), "utf-8");

    const loaded = await loadFlowState(ws);
    expect(loaded?.irVersion).toBe(1);
  });

  it("excludes ir_version from the structural hash", () => {
    // A version change is a reset-class event the engine reports explicitly.
    // Folding it into the hash would report it as ordinary structural drift,
    // which tells an operator nothing about what to do.
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "plan", owner: "pm" }] });
    const hashed = workflowHash(workflow);
    expect(hashed).toBe(workflowHash({ ...workflow, ir_version: 7 } as typeof workflow));
  });

  it("still hashes structural stage changes", () => {
    const a = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "plan", owner: "pm" }] });
    const b = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "plan", owner: "pm", outputs: ["plan.md"] }] });
    expect(workflowHash(a)).not.toBe(workflowHash(b));
  });
});
