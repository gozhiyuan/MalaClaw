import fs from "node:fs/promises";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { resolveWithin } from "./safe-paths.js";
import { finding, type ValidatorFinding } from "./validator-types.js";

/** Any of the dialect-specific Ajv classes; they share the API we use. */
type AnyAjv = Ajv | Ajv2019 | Ajv2020;

// ajv-formats is CJS with an ES-style default in its .d.ts, so the default
// import is the callable plugin at runtime but the namespace to TypeScript.
// Accept either shape rather than asserting one of them.
type AddFormats = (ajv: AnyAjv) => unknown;
const addFormats: AddFormats = typeof addFormatsModule === "function"
  ? (addFormatsModule as unknown as AddFormats)
  : (addFormatsModule as unknown as { default: AddFormats }).default;

/** Cap findings per artifact: a retry prompt with 400 schema errors is worse
 *  than one with the first handful, and the worker only needs the shape. */
const MAX_ERRORS_PER_ARTIFACT = 12;

type CacheEntry = { validate: ValidateFunction; signature: string };
const compiledCache = new Map<string, CacheEntry>();

/**
 * Pick the Ajv dialect from the schema's own `$schema`.
 *
 * The base `Ajv` class only speaks draft-07. Schemas in the wild — including
 * the manifest schema this repo exports — commonly declare draft 2020-12, and
 * compiling those with the draft-07 class fails with an unhelpful
 * "no schema with key or ref .../2020-12/schema". Selecting the right dialect
 * is what makes this validator standards-compliant in practice.
 */
function createAjv(schema: unknown): AnyAjv {
  const declared = typeof (schema as { $schema?: unknown })?.$schema === "string"
    ? ((schema as { $schema: string }).$schema)
    : "";

  // strict: false accepts the ordinary hand-written schemas people actually
  // have (extra annotation keywords, missing `type`, etc.) instead of refusing
  // to compile them. Artifact validation is a quality gate, not a linter for
  // the schema author.
  const options = { allErrors: true, strict: false, allowUnionTypes: true } as const;
  const ajv: AnyAjv = declared.includes("2020-12")
    ? new Ajv2020(options)
    : declared.includes("2019-09")
      ? new Ajv2019(options)
      : new Ajv(options);
  addFormats(ajv);
  return ajv;
}

/** Resolve a declared schema path, refusing anything outside the workspace. */
function resolveSchemaPath(workspaceDir: string, schemaRef: string): string {
  try {
    return resolveWithin(workspaceDir, schemaRef);
  } catch {
    throw new Error(
      `schema_ref "${schemaRef}" must be a relative path inside the workspace`,
    );
  }
}

async function loadValidator(workspaceDir: string, schemaRef: string): Promise<ValidateFunction> {
  const absolutePath = resolveSchemaPath(workspaceDir, schemaRef);
  const stat = await fs.stat(absolutePath);
  // Re-compile when the schema file changes on disk so a corrected schema takes
  // effect on the next attempt rather than after a process restart.
  const signature = `${stat.mtimeMs}:${stat.size}`;
  const cached = compiledCache.get(absolutePath);
  if (cached && cached.signature === signature) return cached.validate;

  const raw = await fs.readFile(absolutePath, "utf-8");
  let schema: unknown;
  try {
    schema = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `schema_ref "${schemaRef}" is not valid JSON: ` +
      `${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let validate: ValidateFunction;
  try {
    validate = createAjv(schema).compile(schema as object);
  } catch (error) {
    throw new Error(
      `schema_ref "${schemaRef}" is not a usable JSON Schema: ` +
      `${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
    );
  }

  compiledCache.set(absolutePath, { validate, signature });
  return validate;
}

function describeError(error: ErrorObject): string {
  const location = error.instancePath.length > 0 ? error.instancePath : "(root)";
  const extra =
    error.keyword === "additionalProperties" && typeof error.params.additionalProperty === "string"
      ? ` ("${error.params.additionalProperty}")`
      : error.keyword === "enum" && Array.isArray(error.params.allowedValues)
        ? ` (allowed: ${error.params.allowedValues.join(", ")})`
        : "";
  return `${location} ${error.message ?? "is invalid"}${extra}`;
}

export type SchemaContracts = Record<string, { schema_ref?: string }>;

/**
 * Validate produced artifacts against their declared JSON Schemas.
 *
 * Returns the same structured finding shape the built-in validators use, so
 * the engine can merge them into one report and the existing retry-prompt
 * machinery surfaces them to the worker with no special casing.
 *
 * `outputPaths` are the CONCRETE paths for this unit (foreach templates already
 * resolved); `contracts` is keyed by those same resolved paths.
 */
export async function validateArtifactSchemas(
  workspaceDir: string,
  contracts: SchemaContracts | undefined,
  outputPaths: string[],
): Promise<ValidatorFinding[]> {
  if (!contracts) return [];
  const findings: ValidatorFinding[] = [];

  for (const outputPath of outputPaths) {
    // Globs and unresolved templates cannot be validated as a single document.
    if (outputPath.includes("*") || outputPath.includes("{{")) continue;
    const schemaRef = contracts[outputPath]?.schema_ref;
    if (!schemaRef) continue;

    let validate: ValidateFunction;
    try {
      validate = await loadValidator(workspaceDir, schemaRef);
    } catch (error) {
      // A broken schema is a workflow-author error, not a worker error, so it
      // is non-retryable: no amount of re-running the worker fixes it.
      findings.push(finding(
        "json_schema_broken",
        `json_schema: ${error instanceof Error ? error.message : String(error)}`,
        { retryable: false, artifact: outputPath, source: schemaRef },
      ));
      continue;
    }

    let content: string;
    try {
      content = await fs.readFile(resolveWithin(workspaceDir, outputPath), "utf-8");
    } catch {
      // required_output_exists reports the clearer finding for a missing file.
      continue;
    }

    let document: unknown;
    try {
      document = JSON.parse(content);
    } catch (error) {
      findings.push(finding(
        "json_schema_invalid_json",
        `json_schema: "${outputPath}" is not valid JSON ` +
        `(${error instanceof Error ? error.message : String(error)})`,
        { artifact: outputPath, source: schemaRef },
      ));
      continue;
    }

    if (validate(document)) continue;
    const errors = validate.errors ?? [];
    for (const error of errors.slice(0, MAX_ERRORS_PER_ARTIFACT)) {
      findings.push(finding(
        "json_schema_violation",
        `json_schema: "${outputPath}" ${describeError(error)} [${schemaRef}]`,
        { artifact: outputPath, source: schemaRef },
      ));
    }
    if (errors.length > MAX_ERRORS_PER_ARTIFACT) {
      findings.push(finding(
        "json_schema_violation",
        `json_schema: "${outputPath}" has ${errors.length - MAX_ERRORS_PER_ARTIFACT} ` +
        "further schema error(s) not shown",
        { artifact: outputPath, source: schemaRef },
      ));
    }
  }

  return findings;
}

/**
 * Preflight: confirm every declared schema exists, parses, and compiles BEFORE
 * any provider spend. A typo in `schema_ref` should fail immediately, not after
 * an expensive stage finally produces the artifact it was supposed to check.
 */
export async function findSchemaContractProblems(
  workspaceDir: string,
  contractsByUnit: Array<{ unit: string; contracts: SchemaContracts }>,
): Promise<string[]> {
  const problems: string[] = [];
  const checked = new Set<string>();

  for (const { unit, contracts } of contractsByUnit) {
    for (const [outputPath, contract] of Object.entries(contracts)) {
      const schemaRef = contract.schema_ref;
      if (!schemaRef || checked.has(schemaRef)) continue;
      checked.add(schemaRef);
      try {
        await loadValidator(workspaceDir, schemaRef);
      } catch (error) {
        problems.push(
          `Stage "${unit}" output "${outputPath}": ` +
          `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  return problems;
}

/** Test seam: drop compiled schemas so a rewritten fixture is re-read. */
export function clearSchemaCache(): void {
  compiledCache.clear();
}
