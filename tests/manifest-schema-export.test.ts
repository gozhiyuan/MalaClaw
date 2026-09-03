import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";
import YAML from "yaml";
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import { SCHEMA_TARGETS, serializeJsonSchema } from "../src/lib/schema-export.js";

const repoRoot = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const schemasDir = path.join(repoRoot, "schemas");

const addFormats = (typeof addFormatsModule === "function"
  ? addFormatsModule
  : (addFormatsModule as unknown as { default: unknown }).default) as (ajv: Ajv) => unknown;

async function committedSchema(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(path.join(schemasDir, file), "utf-8")) as Record<string, unknown>;
}

function compile(schema: Record<string, unknown>) {
  const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
  addFormats(ajv);
  return ajv.compile(schema);
}

async function loadYaml(relativePath: string): Promise<unknown> {
  return YAML.parse(await fs.readFile(path.join(repoRoot, relativePath), "utf-8"));
}

describe("exported JSON Schema", () => {
  it("is committed and current for every target", async () => {
    for (const target of SCHEMA_TARGETS) {
      const expected = serializeJsonSchema(target);
      const actual = await fs.readFile(path.join(schemasDir, target.file), "utf-8");
      // If this fails, run `npm run schema:export` and commit the result.
      expect(actual, `schemas/${target.file} is stale`).toBe(expected);
    }
  });

  it("declares stable $id and generation provenance", async () => {
    for (const target of SCHEMA_TARGETS) {
      const schema = await committedSchema(target.file);
      expect(schema.$id).toBe(target.id);
      expect(schema.$comment).toMatch(/Generated from the canonical Zod schemas/);
      expect(schema.$comment).toMatch(/necessary but not sufficient/);
    }
  });

  it("compiles as a valid JSON Schema document", async () => {
    for (const target of SCHEMA_TARGETS) {
      const schema = await committedSchema(target.file);
      expect(() => compile(schema), `schemas/${target.file} does not compile`).not.toThrow();
    }
  });

  it("accepts the frozen IR v2 conformance manifest", async () => {
    const validate = compile(await committedSchema("manifest.schema.json"));
    const manifest = await loadYaml("tests/fixtures/workflows/ir-v2-corpus.yaml");
    const valid = validate(manifest);
    expect(validate.errors ?? [], JSON.stringify(validate.errors, null, 2)).toEqual([]);
    expect(valid).toBe(true);
  });

  it("accepts the hand-authored SDK reference manifest", async () => {
    const validate = compile(await committedSchema("manifest.schema.json"));
    const manifest = await loadYaml("tests/fixtures/sdk/modular-report.yaml");
    expect(validate(manifest), JSON.stringify(validate.errors, null, 2)).toBe(true);
  });

  it("accepts the workflow block against workflow.schema.json", async () => {
    const validate = compile(await committedSchema("workflow.schema.json"));
    const manifest = (await loadYaml("tests/fixtures/workflows/ir-v2-corpus.yaml")) as { workflow: unknown };
    expect(validate(manifest.workflow), JSON.stringify(validate.errors, null, 2)).toBe(true);
  });

  it("rejects an unknown workflow key, matching the strict Zod schemas", async () => {
    const validate = compile(await committedSchema("workflow.schema.json"));
    expect(validate({ ir_version: 2, stages: [{ id: "plan", owner: "pm" }], maxParallel: 4 })).toBe(false);
  });

  it("exports the structured output union so SDKs can emit either form", async () => {
    const validate = compile(await committedSchema("workflow.schema.json"));
    // Bare string form.
    expect(validate({ ir_version: 2, stages: [{ id: "p", owner: "pm", outputs: ["a.json"] }] })).toBe(true);
    // Object form with a schema contract.
    expect(validate({
      ir_version: 2,
      stages: [{ id: "p", owner: "pm", outputs: [{ path: "a.json", schema_ref: "schemas/a.json" }] }],
    })).toBe(true);
    // Unknown key inside the object form must still be rejected.
    expect(validate({
      ir_version: 2,
      stages: [{ id: "p", owner: "pm", outputs: [{ path: "a.json", schemaRef: "schemas/a.json" }] }],
    })).toBe(false);
  });

  it("describes the pre-transform authoring shape, not the normalized IR", async () => {
    const schema = await committedSchema("workflow.schema.json");
    // output_contracts is produced by the engine's normalization; it must not
    // appear in the contract SDKs write against.
    expect(JSON.stringify(schema)).not.toMatch(/output_contracts/);
  });
});
