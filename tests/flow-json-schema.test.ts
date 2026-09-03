import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef, StandardStage } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { DryRunRuntime } from "../src/lib/workflow/runtimes/dry-run.js";
import { readEvents } from "../src/lib/workflow/state.js";
import { clearSchemaCache, validateArtifactSchemas } from "../src/lib/workflow/json-schema-validator.js";
import type { ValidatorFinding } from "../src/lib/workflow/validator-types.js";

/** validateArtifactSchemas returns structured findings; most assertions here
 *  care about the human-readable line. */
const messages = (items: ValidatorFinding[]): string[] => items.map((item) => item.message);

const tempDirs: string[] = [];
async function makeWorkspace(files: Record<string, string> = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-schema-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const filePath = path.join(dir, rel);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf-8");
  }
  return dir;
}

afterEach(async () => {
  clearSchemaCache();
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

const scorecardSchema = JSON.stringify({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: ["score", "verdict"],
  additionalProperties: false,
  properties: {
    score: { type: "number", minimum: 0, maximum: 10 },
    verdict: { type: "string", enum: ["pass", "fail"] },
  },
});

describe("structured output declarations", () => {
  it("accepts the object form alongside plain strings", () => {
    const stage = StandardStage.parse({
      id: "review",
      owner: "reviewer",
      outputs: ["notes.md", { path: "reports/scorecard.json", schema_ref: "schemas/scorecard.schema.json" }],
    });
    // Downstream consumers keep seeing plain paths.
    expect(stage.outputs).toEqual(["notes.md", "reports/scorecard.json"]);
    expect(stage.output_contracts).toEqual({
      "reports/scorecard.json": { schema_ref: "schemas/scorecard.schema.json" },
    });
  });

  it("omits output_contracts entirely when no output declares one", () => {
    // This is what keeps the change additive: identical IR for existing manifests.
    const stage = StandardStage.parse({ id: "plan", owner: "pm", outputs: ["plan.md"] });
    expect(stage).not.toHaveProperty("output_contracts");
  });

  it("folds allow_unchanged into the existing allow_unchanged_outputs", () => {
    const stage = StandardStage.parse({
      id: "publish",
      owner: "pm",
      outputs: [{ path: "build/report.pdf", allow_unchanged: true }],
    });
    expect(stage.allow_unchanged_outputs).toEqual(["build/report.pdf"]);
    expect(stage).not.toHaveProperty("output_contracts");
  });

  it("does not duplicate a path already listed in allow_unchanged_outputs", () => {
    const stage = StandardStage.parse({
      id: "publish",
      owner: "pm",
      outputs: [{ path: "build/report.pdf", allow_unchanged: true }],
      allow_unchanged_outputs: ["build/report.pdf"],
    });
    expect(stage.allow_unchanged_outputs).toEqual(["build/report.pdf"]);
  });

  it("rejects unknown keys and unsafe paths in the object form", () => {
    expect(() => StandardStage.parse({
      id: "x", owner: "pm", outputs: [{ path: "a.json", schemaRef: "s.json" }],
    })).toThrow();
    expect(() => StandardStage.parse({
      id: "x", owner: "pm", outputs: [{ path: "../escape.json" }],
    })).toThrow();
    expect(() => StandardStage.parse({
      id: "x", owner: "pm", outputs: [{ path: "a.json", schema_ref: "/etc/passwd" }],
    })).toThrow();
  });

  it("produces the same workflow hash whether an output is a string or an object", async () => {
    const { workflowHash } = await import("../src/lib/workflow/state.js");
    const asString = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "p", owner: "pm", outputs: ["a.json"] }] });
    const asObject = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "p", owner: "pm", outputs: [{ path: "a.json" }] }] });
    expect(workflowHash(asObject)).toBe(workflowHash(asString));
  });
});

describe("validateArtifactSchemas", () => {
  it("passes a conforming artifact", async () => {
    const ws = await makeWorkspace({
      "schemas/scorecard.schema.json": scorecardSchema,
      "reports/scorecard.json": JSON.stringify({ score: 8.5, verdict: "pass" }),
    });
    const findings = await validateArtifactSchemas(
      ws,
      { "reports/scorecard.json": { schema_ref: "schemas/scorecard.schema.json" } },
      ["reports/scorecard.json"],
    );
    expect(findings).toEqual([]);
  });

  it("reports path-specific violations", async () => {
    const ws = await makeWorkspace({
      "schemas/scorecard.schema.json": scorecardSchema,
      "reports/scorecard.json": JSON.stringify({ score: 42, verdict: "maybe" }),
    });
    const findings = await validateArtifactSchemas(
      ws,
      { "reports/scorecard.json": { schema_ref: "schemas/scorecard.schema.json" } },
      ["reports/scorecard.json"],
    );
    const joined = messages(findings).join("\n");
    expect(joined).toMatch(/\/score must be <= 10/);
    expect(joined).toMatch(/\/verdict must be equal to one of the allowed values \(allowed: pass, fail\)/);
    // Every finding names the artifact and the schema that rejected it.
    for (const finding of messages(findings)) {
      expect(finding).toMatch(/^json_schema: "reports\/scorecard\.json" /);
      expect(finding).toMatch(/\[schemas\/scorecard\.schema\.json\]$/);
    }
  });

  it("reports a missing required property at the root", async () => {
    const ws = await makeWorkspace({
      "schemas/scorecard.schema.json": scorecardSchema,
      "reports/scorecard.json": JSON.stringify({ score: 5 }),
    });
    const findings = await validateArtifactSchemas(
      ws, { "reports/scorecard.json": { schema_ref: "schemas/scorecard.schema.json" } }, ["reports/scorecard.json"],
    );
    expect(messages(findings).join("\n")).toMatch(/\(root\) must have required property 'verdict'/);
  });

  it("reports unparseable JSON rather than throwing", async () => {
    const ws = await makeWorkspace({
      "schemas/scorecard.schema.json": scorecardSchema,
      "reports/scorecard.json": '{"score":',
    });
    const findings = await validateArtifactSchemas(
      ws, { "reports/scorecard.json": { schema_ref: "schemas/scorecard.schema.json" } }, ["reports/scorecard.json"],
    );
    expect(findings[0].message).toMatch(/is not valid JSON/);
  });

  it("stays silent about a missing artifact, leaving required_output_exists to report it", async () => {
    const ws = await makeWorkspace({ "schemas/scorecard.schema.json": scorecardSchema });
    const findings = await validateArtifactSchemas(
      ws, { "reports/scorecard.json": { schema_ref: "schemas/scorecard.schema.json" } }, ["reports/scorecard.json"],
    );
    expect(findings).toEqual([]);
  });

  it("reports a broken schema as an authoring error instead of passing the artifact", async () => {
    const ws = await makeWorkspace({
      "schemas/bad.schema.json": "{ not json",
      "reports/a.json": "{}",
    });
    const findings = await validateArtifactSchemas(
      ws, { "reports/a.json": { schema_ref: "schemas/bad.schema.json" } }, ["reports/a.json"],
    );
    expect(findings[0].message).toMatch(/schema_ref "schemas\/bad\.schema\.json" is not valid JSON/);
  });

  it.each([
    ["draft 2020-12", "https://json-schema.org/draft/2020-12/schema"],
    ["draft 2019-09", "https://json-schema.org/draft/2019-09/schema"],
    ["draft-07", "http://json-schema.org/draft-07/schema#"],
  ])("compiles a %s schema", async (_label, dialect) => {
    // The base Ajv class only speaks draft-07; the validator must select the
    // dialect from $schema or modern schemas fail to compile at all.
    const ws = await makeWorkspace({
      "schemas/d.schema.json": JSON.stringify({
        $schema: dialect,
        type: "object",
        required: ["n"],
        properties: { n: { type: "integer" } },
      }),
      "out.json": JSON.stringify({ n: "not-an-integer" }),
    });
    const findings = await validateArtifactSchemas(
      ws, { "out.json": { schema_ref: "schemas/d.schema.json" } }, ["out.json"],
    );
    expect(messages(findings).join("\n")).toMatch(/\/n must be integer/);
  });

  it("validates a schema with no $schema declaration", async () => {
    const ws = await makeWorkspace({
      "schemas/plain.schema.json": JSON.stringify({ type: "array", items: { type: "number" } }),
      "out.json": JSON.stringify(["nope"]),
    });
    const findings = await validateArtifactSchemas(
      ws, { "out.json": { schema_ref: "schemas/plain.schema.json" } }, ["out.json"],
    );
    expect(messages(findings).join("\n")).toMatch(/\/0 must be number/);
  });

  it("recompiles after the schema file changes on disk", async () => {
    const ws = await makeWorkspace({
      "schemas/s.schema.json": JSON.stringify({ type: "object", required: ["a"] }),
      "out.json": JSON.stringify({ b: 1 }),
    });
    const contracts = { "out.json": { schema_ref: "schemas/s.schema.json" } };
    expect((await validateArtifactSchemas(ws, contracts, ["out.json"])).length).toBe(1);

    // Fix the schema; the next attempt must see the correction.
    await new Promise((resolve) => setTimeout(resolve, 12));
    await fs.writeFile(
      path.join(ws, "schemas/s.schema.json"),
      JSON.stringify({ type: "object", required: ["b"] }),
      "utf-8",
    );
    expect(await validateArtifactSchemas(ws, contracts, ["out.json"])).toEqual([]);
  });

  it("skips globs and unresolved templates", async () => {
    const ws = await makeWorkspace({ "schemas/scorecard.schema.json": scorecardSchema });
    const findings = await validateArtifactSchemas(
      ws,
      { "evidence/*.json": { schema_ref: "schemas/scorecard.schema.json" } },
      ["evidence/*.json", "results/{{item.id}}.json"],
    );
    expect(findings).toEqual([]);
  });

  it("caps the findings it emits so a retry prompt stays usable", async () => {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      properties[`f${i}`] = { type: "string" };
      required.push(`f${i}`);
    }
    const ws = await makeWorkspace({
      "schemas/wide.schema.json": JSON.stringify({ type: "object", required, properties }),
      "reports/wide.json": "{}",
    });
    const findings = await validateArtifactSchemas(
      ws, { "reports/wide.json": { schema_ref: "schemas/wide.schema.json" } }, ["reports/wide.json"],
    );
    expect(findings.length).toBeLessThanOrEqual(13);
    expect(findings.at(-1)!.message).toMatch(/further schema error\(s\) not shown/);
  });
});

describe("schema contracts in a flow", () => {
  const workflowWithContract = (extra: Record<string, unknown> = {}) => WorkflowDef.parse({
    ir_version: 2,
    stages: [{
      id: "review",
      owner: "reviewer",
      outputs: [{ path: "reports/scorecard.json", schema_ref: "schemas/scorecard.schema.json" }],
      validators: ["required_output_exists"],
      ...extra,
    }],
  });

  it("fails preflight before any spend when schema_ref is missing", async () => {
    const ws = await makeWorkspace();
    const runtime = new DryRunRuntime();
    await expect(runFlow({ workflow: workflowWithContract(), workspaceDir: ws, runtime }))
      .rejects.toThrow(/Output schema contract problems/);
    // Preflight must reject before any unit runs.
    expect((await readEvents(ws)).some((event) => event.type === "unit_started")).toBe(false);
  });

  it("fails preflight when the schema file is not a usable JSON Schema", async () => {
    const ws = await makeWorkspace({ "schemas/scorecard.schema.json": JSON.stringify({ type: "nonsense-type" }) });
    await expect(runFlow({ workflow: workflowWithContract(), workspaceDir: ws, runtime: new DryRunRuntime() }))
      .rejects.toThrow(/not a usable JSON Schema/);
  });

  it("passes when the produced artifact satisfies the schema", async () => {
    const ws = await makeWorkspace({ "schemas/scorecard.schema.json": scorecardSchema });
    const runtime = new DryRunRuntime({
      fixtures: { "reports/scorecard.json": JSON.stringify({ score: 9, verdict: "pass" }) },
    });
    const state = await runFlow({ workflow: workflowWithContract(), workspaceDir: ws, runtime });
    expect(state.status).toBe("completed");
    expect(state.units.review.status).toBe("succeeded");
  });

  it("fails the unit and feeds schema errors into the retry prompt", async () => {
    const ws = await makeWorkspace({ "schemas/scorecard.schema.json": scorecardSchema });
    const runtime = new DryRunRuntime({
      fixtures: { "reports/scorecard.json": JSON.stringify({ score: 99, verdict: "pass" }) },
    });
    const state = await runFlow({
      workflow: workflowWithContract({ retry: { max_attempts: 2 } }),
      workspaceDir: ws,
      runtime,
    });

    expect(state.status).toBe("failed");
    expect(state.units.review.lastError).toMatch(/json_schema.*must be <= 10/);

    // The retry prompt must carry the specific violation, not just "invalid".
    const promptsDir = path.join(ws, ".malaclaw", "flow", "prompts");
    const promptFiles = await fs.readdir(promptsDir);
    const retryPrompt = await fs.readFile(path.join(promptsDir, promptFiles.sort().at(-1)!), "utf-8");
    expect(retryPrompt).toMatch(/must be <= 10/);
    expect(retryPrompt).toMatch(/reports\/scorecard\.json/);
  });

  it("validates per-item artifacts in a foreach pipeline", async () => {
    const ws = await makeWorkspace({
      "schemas/scorecard.schema.json": scorecardSchema,
      "outline.json": JSON.stringify({ sections: [{ id: "s1" }, { id: "s2" }] }),
      // s1 conforms; s2 violates the schema.
      ".malaclaw/fixtures/units/score_sections.score[s1]/reviews/s1.json": JSON.stringify({ score: 7, verdict: "pass" }),
      ".malaclaw/fixtures/units/score_sections.score[s2]/reviews/s2.json": JSON.stringify({ score: 70, verdict: "pass" }),
    });
    const workflow = WorkflowDef.parse({
      ir_version: 2,
      stages: [{
        type: "foreach",
        id: "score_sections",
        foreach: "outline.sections",
        max_parallel: 1,
        steps: [{
          id: "score",
          owner: "reviewer",
          outputs: [{ path: "reviews/{{item.id}}.json", schema_ref: "schemas/scorecard.schema.json" }],
        }],
      }],
    });

    const state = await runFlow({ workflow, workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(state.units["score_sections.score[s1]"].status).toBe("succeeded");
    expect(state.units["score_sections.score[s2]"].status).toBe("failed");
    expect(state.units["score_sections.score[s2]"].lastError).toMatch(/reviews\/s2\.json.*must be <= 10/);
  });
});
