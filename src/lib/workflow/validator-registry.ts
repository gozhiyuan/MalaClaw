import fs from "node:fs/promises";
import { resolveWithin } from "./safe-paths.js";
import { finding, type ValidatorFinding } from "./validator-types.js";

/**
 * The single source of truth for which built-in validators exist.
 *
 * Docs and tests enumerate this rather than maintaining a parallel hand-written
 * list — a documented-but-unimplemented validator is a silently skipped quality
 * gate for anyone who copies it out of the docs.
 */
export type BuiltinValidator = {
  id: string;
  /** One line, used by docs and `scaffold`/skill guidance. */
  description: string;
  /** Which declared outputs it inspects. */
  appliesTo: string;
  run(outputs: string[], workspaceDir: string): Promise<ValidatorFinding[]>;
};

/** Globs and unresolved {{item}} templates are not single readable files. */
function concreteOutputs(outputs: string[]): string[] {
  return outputs.filter((o) => !o.includes("*") && !o.includes("{{"));
}

// Unsafe paths resolve to "" and read as missing — fail closed.
function safeJoin(workspaceDir: string, output: string): string {
  try {
    return resolveWithin(workspaceDir, output);
  } catch {
    return "";
  }
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }
}

function define(validator: BuiltinValidator): BuiltinValidator {
  return validator;
}

const registry: Record<string, BuiltinValidator> = {
  required_output_exists: define({
    id: "required_output_exists",
    description: "Every concrete declared output was produced.",
    appliesTo: "all concrete outputs",
    async run(outputs, workspaceDir) {
      const findings: ValidatorFinding[] = [];
      for (const output of concreteOutputs(outputs)) {
        if ((await readIfExists(safeJoin(workspaceDir, output))) === null) {
          findings.push(finding(
            "required_output_exists",
            `required_output_exists: "${output}" was not produced`,
            { artifact: output, source: "required_output_exists" },
          ));
        }
      }
      return findings;
    },
  }),

  non_empty_markdown: define({
    id: "non_empty_markdown",
    description: "Markdown outputs exist and are not blank.",
    appliesTo: ".md outputs",
    async run(outputs, workspaceDir) {
      const findings: ValidatorFinding[] = [];
      for (const output of concreteOutputs(outputs).filter((o) => o.endsWith(".md"))) {
        const content = await readIfExists(safeJoin(workspaceDir, output));
        if (content === null || content.trim().length === 0) {
          findings.push(finding(
            "non_empty_markdown",
            `non_empty_markdown: "${output}" is missing or empty`,
            { artifact: output, source: "non_empty_markdown" },
          ));
        }
      }
      return findings;
    },
  }),

  json_parseable: define({
    id: "json_parseable",
    description: "JSON outputs parse as a single JSON document.",
    appliesTo: ".json outputs",
    async run(outputs, workspaceDir) {
      const findings: ValidatorFinding[] = [];
      // ".jsonl" does not end with ".json", so the two validators never overlap.
      for (const output of concreteOutputs(outputs).filter((o) => o.endsWith(".json"))) {
        const content = await readIfExists(safeJoin(workspaceDir, output));
        if (content === null) {
          findings.push(finding(
            "json_parseable",
            `json_parseable: "${output}" was not produced`,
            { artifact: output, source: "json_parseable" },
          ));
          continue;
        }
        try {
          JSON.parse(content);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          findings.push(finding(
            "json_parseable",
            `json_parseable: "${output}" is not valid JSON (${detail})`,
            { artifact: output, source: "json_parseable" },
          ));
        }
      }
      return findings;
    },
  }),

  jsonl_parseable: define({
    id: "jsonl_parseable",
    description: "Every non-blank line of a JSONL output parses as JSON.",
    appliesTo: ".jsonl outputs",
    async run(outputs, workspaceDir) {
      const findings: ValidatorFinding[] = [];
      for (const output of concreteOutputs(outputs).filter((o) => o.endsWith(".jsonl"))) {
        const content = await readIfExists(safeJoin(workspaceDir, output));
        if (content === null) {
          findings.push(finding(
            "jsonl_parseable",
            `jsonl_parseable: "${output}" was not produced`,
            { artifact: output, source: "jsonl_parseable" },
          ));
          continue;
        }
        const lines = content.split("\n").filter((l) => l.trim().length > 0);
        for (let i = 0; i < lines.length; i++) {
          try {
            JSON.parse(lines[i]);
          } catch {
            findings.push(finding(
              "jsonl_parseable",
              `jsonl_parseable: "${output}" line ${i + 1} is not valid JSON`,
              { artifact: output, source: "jsonl_parseable" },
            ));
            break;
          }
        }
      }
      return findings;
    },
  }),
};

export const BUILTIN_VALIDATORS: Readonly<Record<string, BuiltinValidator>> = Object.freeze(registry);

export const BUILTIN_VALIDATOR_IDS: readonly string[] = Object.freeze(Object.keys(registry).sort());

/** Own-property check, not `registry[name]`: a bare index lookup resolves
 *  inherited names like "toString" to an Object.prototype function, which would
 *  then be invoked as a validator instead of failing closed. */
export function isBuiltinValidator(name: string): boolean {
  return Object.hasOwn(registry, name);
}

export function getBuiltinValidator(name: string): BuiltinValidator | undefined {
  return isBuiltinValidator(name) ? registry[name] : undefined;
}
