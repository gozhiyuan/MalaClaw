import fs from "node:fs/promises";
import path from "node:path";
import type { Dirent } from "node:fs";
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

/**
 * The invariant: a stage must produce at least one declared artifact.
 *
 * Globs are only enforced when there is no concrete output to check, because
 * that is the case where validation would otherwise be vacuous — a stage whose
 * every declared output is a glob could write nothing and still report success.
 *
 * Incidental globs beside a concrete output stay unenforced on purpose. Real
 * manifests declare things like `figures/*.svg` next to a required `.tex`, and
 * a run with no figures is legitimate; failing those would turn an optional
 * artifact into a required one.
 */
function enforceableGlobs(outputs: string[]): string[] {
  if (concreteOutputs(outputs).length > 0) return [];
  return outputs.filter((o) => o.includes("*") && !o.includes("{{"));
}

/** Match a workspace-relative glob without pulling in a glob dependency.
 *  `*` matches within one path segment; `**` spans segments. */
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === "**/") return "(?:.*/)?";
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      return part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${escaped}$`);
}

async function globMatches(workspaceDir: string, pattern: string): Promise<boolean> {
  const normalized = pattern.split(path.sep).join("/");
  const base = normalized.split("/").findIndex((segment) => segment.includes("*"));
  const rootRel = normalized.split("/").slice(0, Math.max(base, 0)).join("/");
  let root: string;
  try {
    root = rootRel ? resolveWithin(workspaceDir, rootRel) : workspaceDir;
  } catch { return false; }

  const matcher = globToRegExp(normalized);
  const walk = async (dir: string, prefix: string): Promise<boolean> => {
    let entries: Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (await walk(path.join(dir, entry.name), rel)) return true; continue; }
      if (matcher.test(rel)) return true;
    }
    return false;
  };
  return walk(root, rootRel);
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
    description: "Declared outputs were produced; a glob is enforced when it is the only declared output.",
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
      for (const pattern of enforceableGlobs(outputs)) {
        if (!(await globMatches(workspaceDir, pattern))) {
          findings.push(finding(
            "required_output_exists",
            `required_output_exists: "${pattern}" matched no file`,
            { artifact: pattern, source: "required_output_exists" },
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
