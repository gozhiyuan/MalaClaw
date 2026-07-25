import { zodToJsonSchema } from "zod-to-json-schema";
import type { ZodTypeAny } from "zod";
import { Manifest, WorkflowDef } from "./schema.js";

/**
 * Export JSON Schema from the canonical Zod IR.
 *
 * The Zod schemas in schema.ts are the single definition of the execution IR.
 * Cross-language SDKs and editor tooling consume these generated artifacts
 * rather than hand-maintaining a parallel schema.
 *
 * Two deliberate limitations, restated in every generated file:
 *
 *  - `.transform()` is exported using its INPUT shape, because these schemas
 *    describe the YAML a human or SDK writes — not the normalized form the
 *    engine sees after parsing.
 *  - `.superRefine()` cross-field rules (duplicate stage ids, tool_catalog
 *    references, stop_when requiring max_rounds) are not expressible in JSON
 *    Schema. Validity here is NECESSARY BUT NOT SUFFICIENT; the engine's own
 *    validation stays authoritative.
 */

export const SCHEMA_EXPORT_NOTICE = [
  "Generated from the canonical Zod schemas in src/lib/schema.ts by",
  "scripts/export-manifest-schema.mjs. Do not edit by hand.",
  "JSON Schema validity is necessary but not sufficient: cross-field rules",
  "(duplicate ids, tool_catalog references, stop_when/max_rounds) are enforced",
  "by the engine, not expressible here.",
].join(" ");

export type SchemaTarget = {
  file: string;
  id: string;
  title: string;
  name: string;
  schema: ZodTypeAny;
};

export const SCHEMA_TARGETS: readonly SchemaTarget[] = [
  {
    file: "manifest.schema.json",
    id: "https://github.com/gozhiyuan/MalaClaw/schemas/manifest.schema.json",
    title: "MalaClaw project manifest (malaclaw.yaml)",
    name: "Manifest",
    schema: Manifest,
  },
  {
    file: "workflow.schema.json",
    id: "https://github.com/gozhiyuan/MalaClaw/schemas/workflow.schema.json",
    title: "MalaClaw workflow execution IR (the workflow: block)",
    name: "WorkflowDef",
    schema: WorkflowDef,
  },
];

/**
 * Draft-07 is deliberate, for two reasons:
 *
 *  1. Correctness. zod-to-json-schema only emits the numeric `exclusiveMinimum`
 *     required by draft-07 and later under its `jsonSchema7` target; its
 *     `jsonSchema2019-09` target emits the draft-04 BOOLEAN form, which makes
 *     the document invalid against the 2019-09 metaschema.
 *  2. Reach. Draft-07 is the dialect every cross-language consumer this schema
 *     exists for handles out of the box — Python `jsonschema`, Pydantic, ajv's
 *     default class, and editor YAML tooling.
 */
const JSON_SCHEMA_DIALECT = "http://json-schema.org/draft-07/schema#";

export function buildJsonSchema(target: SchemaTarget): Record<string, unknown> {
  const generated = zodToJsonSchema(target.schema, {
    name: target.name,
    target: "jsonSchema7",
    effectStrategy: "input",
    $refStrategy: "root",
  }) as Record<string, unknown>;

  // zodToJsonSchema emits its own $schema; ours must win.
  return {
    ...generated,
    $schema: JSON_SCHEMA_DIALECT,
    $id: target.id,
    title: target.title,
    $comment: SCHEMA_EXPORT_NOTICE,
  };
}

/** Canonical serialized form — the exact bytes the repository commits. */
export function serializeJsonSchema(target: SchemaTarget): string {
  return `${JSON.stringify(buildJsonSchema(target), null, 2)}\n`;
}
