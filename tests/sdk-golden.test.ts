import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";
import YAML from "yaml";
import { Manifest } from "../src/lib/schema.js";
import { workflowHash } from "../src/lib/workflow/state.js";
import {
  action,
  actionDispatchStage,
  agentStage,
  defineWorkflow,
  emitManifestYaml,
  emitWorkflowYaml,
  foreachStage,
  humanReview,
  loopStage,
  remoteJobStage,
  scriptStage,
  stage,
  step,
  type DefinedWorkflow,
} from "../src/sdk/index.js";

const repoRoot = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const fixture = path.join(repoRoot, "tests", "fixtures", "sdk", "modular-report.yaml");

async function handAuthored(): Promise<Manifest> {
  return Manifest.parse(YAML.parse(await fs.readFile(fixture, "utf-8")));
}

/** The SDK expression of tests/fixtures/sdk/modular-report.yaml. */
function throughSdk(): DefinedWorkflow {
  return defineWorkflow({
    id: "modular-report",
    name: "Modular Report",
    external_inputs: ["inputs/brief.md"],
    max_parallel: 2,
    tool_catalog: [
      action({
        id: "expand_research",
        owner: "researcher",
        inputs: ["reports/gap-analysis.json"],
        outputs: ["research/expansion.jsonl"],
        validators: ["jsonl_parseable"],
        max_invocations: 2,
      }),
    ],
    stages: [
      agentStage({
        id: "analyze",
        owner: "architect",
        runtime: "codex",
        inputs: ["inputs/brief.md"],
        outputs: ["reports/architecture.json", "outline.json"],
        validators: ["json_parseable"],
        retry: 3,
      }),
      humanReview({
        id: "approve_analysis",
        owner: "pm",
        inputs: ["reports/architecture.json"],
      }),
      foreachStage({
        id: "draft_sections",
        foreach: "outline.sections",
        item_name: "section",
        max_parallel: 2,
        steps: [
          step({
            id: "draft",
            owner: "writer",
            inputs: ["reports/architecture.json"],
            outputs: ["chapters/{{section.id}}.md"],
            validators: ["required_output_exists"],
          }),
        ],
      }),
      loopStage({
        id: "quality_loop",
        max_rounds: 3,
        stop_when: "review_score >= 8",
        on_exhaustion: "fail",
        stages: [
          stage({ id: "score", owner: "reviewer", outputs: ["reports/metrics.json"], validators: ["json_parseable"] }),
          stage({
            id: "gap_analysis",
            owner: "reviewer",
            inputs: ["reports/metrics.json"],
            outputs: ["reports/gap-analysis.json"],
          }),
          stage({
            id: "propose_repairs",
            owner: "pm",
            inputs: ["reports/gap-analysis.json"],
            outputs: ["plans/repair-plan.json"],
          }),
          actionDispatchStage({
            id: "dispatch_repairs",
            owner: "pm",
            plan_path: "plans/repair-plan.json",
            outputs: ["reports/action-dispatch.json"],
            max_actions: 3,
            allowed_actions: ["expand_research"],
            when: "review_score < 8",
          }),
        ],
      }),
      remoteJobStage({
        id: "train_model",
        owner: "ml-engineer",
        inputs: ["reports/architecture.json"],
        outputs: ["results/trials.jsonl"],
        validators: ["jsonl_parseable"],
        command: ["python3", "adapters/modal/adapter.py"],
      }),
      scriptStage({
        id: "publish",
        owner: "pm",
        inputs: ["results/trials.jsonl"],
        outputs: ["build/report.pdf"],
        command: ["node", "scripts/publish.mjs"],
        validators: ["required_output_exists"],
      }),
    ],
  });
}

describe("SDK golden parity", () => {
  it("produces the same structural workflow hash as the hand-authored YAML", async () => {
    const expected = await handAuthored();
    expect(workflowHash(throughSdk().workflow)).toBe(workflowHash(expected.workflow!));
  });

  it("produces a byte-identical default-applied IR", async () => {
    const expected = await handAuthored();
    expect(throughSdk().workflow).toEqual(expected.workflow);
  });

  it("produces the same full manifest", async () => {
    const expected = await handAuthored();
    const built = throughSdk().manifest({ attachedAgents: ["architect", "pm", "writer", "reviewer", "researcher", "ml-engineer"] });
    expect(built).toEqual(expected);
  });
});

describe("SDK YAML emitter", () => {
  it("emits YAML that re-parses to the same IR", () => {
    const defined = throughSdk();
    const emitted = emitWorkflowYaml(defined, { banner: false });
    const reparsed = Manifest.parse({ workflow: (YAML.parse(emitted) as { workflow: unknown }).workflow });
    expect(workflowHash(reparsed.workflow!)).toBe(workflowHash(defined.workflow));
  });

  it("emits a manifest that parses and matches the hand-authored fixture", async () => {
    const emitted = emitManifestYaml(throughSdk(), { banner: false, attachedAgents: ["architect", "pm", "writer", "reviewer", "researcher", "ml-engineer"] });
    expect(Manifest.parse(YAML.parse(emitted))).toEqual(await handAuthored());
  });

  it("emits the minimal authored form, not the fully defaulted IR", () => {
    const emitted = emitWorkflowYaml(throughSdk(), { banner: false });
    // Defaults the author never wrote must not appear as noise.
    expect(emitted).not.toMatch(/optional_inputs:/);
    expect(emitted).not.toMatch(/allow_unchanged_outputs:/);
    expect(emitted).not.toMatch(/image_inputs:/);
    expect(emitted).not.toMatch(/skippable:/);
    // But real content is present.
    expect(emitted).toMatch(/stop_when: review_score >= 8/);
  });

  it("includes a regeneration banner by default and omits it on request", () => {
    const defined = throughSdk();
    expect(emitWorkflowYaml(defined, { sourcePath: "workflow.ts" }))
      .toMatch(/^# Generated by malaclaw compile\. Do not edit by hand\.\n# Source: workflow\.ts/);
    expect(emitWorkflowYaml(defined, { banner: false })).not.toMatch(/^#/);
  });

  it("does not fold long lines, keeping generated YAML diffable", () => {
    const defined = defineWorkflow({
      stages: [stage({
        id: "plan",
        owner: "pm",
        instructions: [
          "This is a deliberately long stage instruction that would be wrapped by the default YAML line width and become painful to review in a diff.",
        ],
      })],
    });
    const emitted = emitWorkflowYaml(defined, { banner: false });
    expect(emitted).toMatch(/become painful to review in a diff\./);
    // The instruction must occupy a single line.
    const instructionLines = emitted.split("\n").filter((line) => line.includes("deliberately long stage instruction"));
    expect(instructionLines).toHaveLength(1);
  });

  it("refuses to emit YAML that would not round-trip", () => {
    // Tamper with the authored source after validation so the emitted text no
    // longer matches the parsed IR. The emitter must catch this rather than
    // writing a manifest that executes differently than it validated.
    const defined = throughSdk();
    (defined.source.stages as Array<Record<string, unknown>>)[0].outputs = ["reports/tampered.json"];
    expect(() => emitWorkflowYaml(defined, { banner: false })).toThrow(/does not round-trip/);
  });
});
