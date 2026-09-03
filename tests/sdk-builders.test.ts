import { describe, it, expect } from "vitest";
import { WorkflowDef } from "../src/lib/schema.js";
import {
  action,
  actionDispatchStage,
  agentStage,
  defineWorkflow,
  foreachStage,
  humanReview,
  loopStage,
  remoteJobStage,
  scriptStage,
  stage,
  step,
  DEFAULT_REVIEW_OWNER,
  DEFAULT_SCRIPT_OWNER,
} from "../src/sdk/index.js";

describe("stage builders", () => {
  it("normalizes an array command into cmd/args", () => {
    expect(scriptStage({ id: "publish", owner: "pm", command: ["node", "scripts/publish.mjs", "--strict"] }))
      .toMatchObject({ command: { cmd: "node", args: ["scripts/publish.mjs", "--strict"] } });
  });

  it("accepts an explicit command object and defaults args", () => {
    expect(scriptStage({ id: "publish", owner: "pm", command: { cmd: "make" } }))
      .toMatchObject({ command: { cmd: "make", args: [] } });
  });

  it("rejects an empty command array", () => {
    expect(() => scriptStage({ id: "x", owner: "pm", command: [] as unknown as string[] }))
      .toThrow(/must start with the executable name/);
  });

  it("normalizes a numeric retry shorthand", () => {
    expect(stage({ id: "plan", owner: "pm", retry: 3 })).toMatchObject({ retry: { max_attempts: 3 } });
    expect(stage({ id: "plan", owner: "pm", retry: { max_attempts: 2 } })).toMatchObject({ retry: { max_attempts: 2 } });
  });

  it("omits keys the author never set so emitted YAML stays minimal", () => {
    // The decisive property: no `inputs: []`, `validators: []` noise.
    expect(Object.keys(stage({ id: "plan", owner: "pm" })).sort()).toEqual(["id", "owner"]);
  });

  it("preserves explicit empty arrays and false values", () => {
    const built = stage({ id: "plan", owner: "pm", validators: [], requires_human_approval: false });
    expect(built).toMatchObject({ validators: [], requires_human_approval: false });
  });

  it("leaves `type` implicit on standard stages", () => {
    // Keeps generated YAML byte-comparable with hand-written YAML.
    expect(stage({ id: "plan", owner: "pm" })).not.toHaveProperty("type");
  });

  it("applies stage-kind runtimes and owner fallbacks", () => {
    expect(scriptStage({ id: "s", command: ["make"] }))
      .toMatchObject({ runtime: "script", owner: DEFAULT_SCRIPT_OWNER });
    expect(remoteJobStage({ id: "r", command: ["python3", "adapter.py"] }))
      .toMatchObject({ runtime: "remote-job", owner: DEFAULT_SCRIPT_OWNER });
    expect(humanReview({ id: "approve" }))
      .toMatchObject({ requires_human_approval: true, owner: DEFAULT_REVIEW_OWNER });
  });

  it("lets an explicit owner and runtime override the defaults", () => {
    expect(scriptStage({ id: "s", owner: "pm", runtime: "dry-run", command: ["make"] }))
      .toMatchObject({ owner: "pm", runtime: "dry-run" });
  });

  it("builds foreach and loop stages with their discriminants", () => {
    expect(foreachStage({ id: "f", foreach: "outline.sections", steps: [step({ id: "draft", owner: "writer" })] }))
      .toMatchObject({ type: "foreach", foreach: "outline.sections" });
    expect(loopStage({ id: "l", max_rounds: 3, stages: [stage({ id: "score", owner: "pm" })] }))
      .toMatchObject({ type: "loop", max_rounds: 3 });
    expect(actionDispatchStage({ id: "d", owner: "pm", plan_path: "plans/p.json" }))
      .toMatchObject({ type: "action_dispatch", plan_path: "plans/p.json" });
  });

  it("refuses empty foreach and loop bodies", () => {
    expect(() => foreachStage({ id: "f", foreach: "a.b", steps: [] })).toThrow(/at least one step/);
    expect(() => loopStage({ id: "l", max_rounds: 2, stages: [] })).toThrow(/at least one child stage/);
  });
});

describe("defineWorkflow", () => {
  const simple = () => defineWorkflow({
    id: "repository-report",
    stages: [
      agentStage({ id: "analyze", owner: "architect", runtime: "codex", outputs: ["reports/architecture.json"] }),
      humanReview({ id: "approve_analysis", owner: "pm", inputs: ["reports/architecture.json"] }),
      scriptStage({ id: "publish", owner: "pm", command: ["node", "scripts/publish.mjs"], outputs: ["build/report.pdf"] }),
    ],
  });

  it("returns an IR that passes WorkflowDef.parse()", () => {
    const defined = simple();
    expect(() => WorkflowDef.parse(defined.source)).not.toThrow();
    expect(defined.workflow.stages).toHaveLength(3);
    // The compiler stamps the generation it targets; an author never does.
    expect(defined.workflow.ir_version).toBe(2);
  });

  it("keeps the project id out of the IR", () => {
    // WorkflowDef is strict and has no `id`; smuggling one in would fail parse.
    const defined = simple();
    expect(defined.id).toBe("repository-report");
    expect(defined.source).not.toHaveProperty("id");
    expect(defined.manifest().project?.id).toBe("repository-report");
  });

  it("rejects an invalid workflow at authoring time with a pointed error", () => {
    expect(() => defineWorkflow({
      // `id` with a leading dash violates the safe-id pattern.
      stages: [stage({ id: "-bad", owner: "pm" })],
    })).toThrow(/produced an invalid workflow/);
  });

  it("rejects unknown workflow keys rather than silently dropping them", () => {
    expect(() => defineWorkflow({
      stages: [stage({ id: "plan", owner: "pm" })],
      // A typo that would drop a real setting must fail loudly.
      maxParallel: 4,
    } as never)).toThrow(/produced an invalid workflow/);
  });

  it("refuses a workflow with no stages", () => {
    expect(() => defineWorkflow({ stages: [] })).toThrow(/at least one stage/);
  });

  it("collects owners from stages, steps, loop children and the catalog", () => {
    const defined = defineWorkflow({
      tool_catalog: [action({ id: "expand", owner: "researcher", outputs: ["research/x.jsonl"] })],
      stages: [
        stage({ id: "plan", owner: "pm" }),
        foreachStage({ id: "draft", foreach: "outline.sections", steps: [step({ id: "write", owner: "writer" })] }),
        loopStage({ id: "loop", max_rounds: 2, stages: [stage({ id: "review", owner: "reviewer" })] }),
      ],
    });
    expect(defined.owners()).toEqual(["pm", "researcher", "reviewer", "writer"]);
  });

  it("runs semantic validation against supplied owners", () => {
    const defined = simple();
    expect(defined.validate(defined.owners()).errors).toEqual([]);
    expect(defined.validate(["architect"]).errors.join("\n")).toMatch(/owner "pm" is not an agent/);
  });

  it("builds a manifest with explicit workflow owners", () => {
    const manifest = simple().manifest({ attachedAgents: ["pm"] });
    expect(manifest.project?.attached_agents).toEqual(["pm"]);
    expect(manifest.workflow?.stages[0].id).toBe("analyze");
  });

  it("does not emit a provisioning runtime", () => {
    expect(simple().manifest()).not.toHaveProperty("runtime");
  });

  it("validates catalog references through the same superRefine as the engine", () => {
    expect(() => defineWorkflow({
      tool_catalog: [action({ id: "known", owner: "pm" })],
      stages: [actionDispatchStage({
        id: "dispatch", owner: "pm", plan_path: "plans/p.json",
        allowed_actions: ["not_in_catalog"],
      })],
    })).toThrow(/Unknown catalog action/);
  });
});
