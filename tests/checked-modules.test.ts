import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { artifactStage, composeModules, defineModule, defineWorkflow, moduleInstance, useModule } from "../src/sdk/index.js";
import { createTaskWorkspace } from "../src/lib/workflow/task-workspace.js";
import { diffTaskWorkspace, validateDiff } from "../src/lib/workflow/effects.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
const output = { path: "report.json", schema_ref: "schemas/report.json" };
const producer = defineModule({
  id: "report", version: "1.0.0", config: z.object({}).strict(),
  artifacts: { inputs: [{ path: "brief.md" }], outputs: [output] },
  stages: (ctx) => [artifactStage({ id: ctx.id("write"), owner: "writer", runtime: "script",
    inputs: ["brief.md"], outputs: [output], command: ["node", "write.mjs"], additionalReads: ["write.mjs"] })],
});
const consumer = defineModule({
  id: "publish", version: "1.0.0", config: z.object({}).strict(),
  artifacts: { inputs: [output], outputs: [{ path: "release.md" }] },
  stages: (ctx) => [artifactStage({ id: ctx.id("release"), owner: "writer", runtime: "script",
    inputs: ["report.json"], outputs: ["release.md"], command: ["node", "publish.mjs"] })],
});

describe("checked artifact modules", () => {
  it("cannot bypass transactional isolation through a plain stage kind", () => {
    expect(() => artifactStage({ id: "unsafe", owner: "writer", outputs: ["report.json"],
      kind: "plain" as never })).toThrow(/transactional/);
  });
  it("emits ordinary IR with each artifact's effects derived once", () => {
    const stages = composeModules({ externalInputs: [{ path: "brief.md" }], modules: [moduleInstance(producer), moduleInstance(consumer)] });
    const workflow = defineWorkflow({ stages }).workflow;
    expect(workflow.stages[0]).toMatchObject({
      reads: ["brief.md", "schemas/report.json", "write.mjs"], owns: ["report.json"], writes: ["report.json"],
      output_contracts: { "report.json": { schema_ref: "schemas/report.json" } },
    });
    expect(workflow.stages.map((stage) => stage.id)).toEqual(["report_write", "publish_release"]);
    expect(stages).toEqual([...useModule(producer), ...useModule(consumer)]);
  });
  it("refuses missing, late, untyped and incompatible producers before execution", () => {
    expect(() => composeModules({ modules: [moduleInstance(producer)] })).toThrow(/missing producer/);
    expect(() => composeModules({ externalInputs: [{ path: "brief.md" }], modules: [moduleInstance(consumer), moduleInstance(producer)] })).toThrow(/missing producer/);
    for (const schema_ref of [undefined, "schemas/other.json"]) {
      expect(() => composeModules({ externalInputs: [{ path: "report.json", schema_ref }], modules: [moduleInstance(consumer)] })).toThrow(/schema mismatch/);
    }
  });
  it("refuses false output promises and undeclared boundary inputs", () => {
    for (const stages of [
      (ctx: Parameters<typeof producer.stages>[0]) => [ctx.stage({ id: "noop", owner: "writer" })],
      (ctx: Parameters<typeof producer.stages>[0]) => [ctx.stage({ id: "bad", owner: "writer", inputs: ["secret.md"], outputs: [output] })],
    ]) expect(() => composeModules({ externalInputs: [{ path: "brief.md" }], modules: [moduleInstance({ ...producer, stages })] })).toThrow(/promised output|undeclared interface/);
  });
  it("refuses duplicate producers and unsafe or wildcard interfaces", () => {
    expect(() => composeModules({ externalInputs: [{ path: "brief.md" }], modules: [moduleInstance(producer), moduleInstance(producer, { as: "second" })] })).toThrow(/duplicate producer/);
    for (const value of ["../secret", "data/*.json", "data/", "/absolute"]) {
      expect(() => composeModules({ externalInputs: [{ path: value }], modules: [] })).toThrow();
    }
  });
  it("does not claim disabled or conditional outputs are guaranteed", () => {
    const disabled = { ...producer, stages: (ctx: Parameters<typeof producer.stages>[0]) => [ctx.stage({ id: "write", owner: "writer", enabled: false, skippable: true, outputs: [output] })] };
    expect(() => composeModules({ externalInputs: [{ path: "brief.md" }], modules: [moduleInstance(disabled)] })).toThrow(/straight-line/);
    for (const extra of [{ when: "metrics.ready == 1" }, { skippable: true }]) {
      const conditional = { ...producer, stages: (ctx: Parameters<typeof producer.stages>[0]) => [ctx.stage({ id: "write", owner: "writer", outputs: [output], ...extra })] };
      expect(() => composeModules({ externalInputs: [{ path: "brief.md" }], modules: [moduleInstance(conditional)] })).toThrow(/straight-line/);
    }
  });
  it("derives actual isolation and detects an undeclared side effect", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "checked-modules-")); roots.push(root);
    await fs.writeFile(path.join(root, "brief.md"), "scope");
    await fs.writeFile(path.join(root, "private.md"), "not an input");
    const stage = useModule(producer)[0];
    const unit = { unitKey: String(stage.id), reads: stage.reads as string[], owns: stage.owns as string[], writes: stage.writes as string[] };
    const task = await createTaskWorkspace(root, unit, { invocationId: "i1", snapshotId: "s1" }); roots.push(task.root);
    await expect(fs.access(path.join(task.root, "private.md"))).rejects.toThrow();
    await fs.writeFile(path.join(task.root, "report.json"), "{}");
    expect(validateDiff(await diffTaskWorkspace(task, unit), unit)).toBeNull();
    await fs.writeFile(path.join(task.root, "unlisted.json"), "{}");
    expect(validateDiff(await diffTaskWorkspace(task, unit), unit)).toBe("undeclared_write");
  });
});
