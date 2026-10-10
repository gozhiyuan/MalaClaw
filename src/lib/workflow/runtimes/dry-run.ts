import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { StageRunOutcome } from "../../schema.js";
import { resolveWithin } from "../safe-paths.js";
import type { RuntimeHealth, StageRunRequest, StageRunResult, WorkerRuntime } from "./base.js";
import { CLI_HARNESS_CAPABILITIES, effectRoot } from "./base.js";

export type DryRunOptions = {
  /** Exact content for specific output paths. */
  fixtures?: Record<string, string>;
  /** Scripted outcome queues per unit key; once drained, runs succeed. */
  outcomes?: Record<string, StageRunOutcome[]>;
  /** Deterministic artifact/runtime faults, consumed once per unit invocation.
   * Tests use this to exercise the same retry and validator boundaries that
   * variable model output reaches in live runs. */
  faults?: Record<string, DryRunFault[]>;
};

export type DryRunFault =
  | "throw"
  | "omit_outputs"
  | "empty_outputs"
  | "truncated_json"
  | "unchanged_outputs";

function isConcrete(outputPath: string): boolean {
  return !outputPath.includes("*") && !outputPath.includes("{{");
}

function globPattern(outputPath: string): RegExp {
  const pattern = outputPath.split(/(\*\*|\*)/).map((part) => {
    if (part === "**") return ".*";
    if (part === "*") return "[^/]*";
    return part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }).join("");
  return new RegExp(`^${pattern}$`);
}

async function fixtureFilesForGlob(
  fixturesRoot: string,
  unitKey: string,
  output: string,
): Promise<Array<{ output: string; content: string }>> {
  // A glob is a capability envelope, not permission to copy a fixture tree.
  // Only regular fixture files whose relative path matches the declared output
  // pattern are materialized, and a unit-local file shadows a shared one.
  const pattern = globPattern(output);
  const wildcard = output.search(/\*/);
  const prefix = wildcard < 0 ? output : output.slice(0, wildcard);
  const base = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
  const entries = new Map<string, string>();

  async function collect(root: string): Promise<void> {
    const directory = resolveWithin(root, base || ".");
    async function walk(current: string): Promise<void> {
      const children = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        const childPath = path.join(current, child.name);
        if (child.isDirectory()) await walk(childPath);
        else if (child.isFile()) {
          const relative = path.relative(root, childPath).split(path.sep).join("/");
          if (pattern.test(relative)) entries.set(relative, await fs.readFile(childPath, "utf-8"));
        }
      }
    }
    await walk(directory);
  }

  await collect(fixturesRoot);
  await collect(path.join(fixturesRoot, "units", unitKey));
  return [...entries].sort(([left], [right]) => left.localeCompare(right))
    .map(([matchedOutput, content]) => ({ output: matchedOutput, content }));
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch {
    return null;
  }
}

/** Resolve a digest placeholder against the isolated task workspace.
 *
 * A deterministic model fixture sometimes has to attest to a real script
 * artifact produced earlier in the same unit graph (for example a visual-QA
 * response binds itself to the just-rendered page manifest).  Keeping this as
 * a tiny explicit interpolation avoids domain-specific simulation behavior
 * and, importantly, hashes the materialized task copy rather than bypassing
 * isolation to read canonical state.
 */
async function expandFixture(content: string, req: StageRunRequest): Promise<string> {
  const placeholders = [...content.matchAll(/\{\{sha256:([^{}]+)\}\}/g)];
  if (placeholders.length === 0) return content;
  let expanded = content;
  for (const placeholder of placeholders) {
    const relativePath = placeholder[1]!.trim();
    const filePath = resolveWithin(effectRoot(req), relativePath);
    const bytes = await fs.readFile(filePath).catch(() => null);
    if (bytes === null) throw new Error(`dry-run fixture digest source is missing: ${relativePath}`);
    const digest = createHash("sha256").update(bytes).digest("hex");
    expanded = expanded.replace(placeholder[0], digest);
  }
  return expanded;
}

/** Deterministic runtime for tests, CI, and workflow dry runs. Writes every
 *  concrete declared output (fixture content or a placeholder) and never
 *  calls a model. */
export class DryRunRuntime implements WorkerRuntime {
  readonly id = "dry-run";
  // A simulator accepts every contract: workflows written for harness
  // runtimes must stay dry-runnable in CI.
  // ...but it calls no model, so it spends nothing it could fail to report.
  readonly capabilities = { ...CLI_HARNESS_CAPABILITIES, meters_usage: false };
  private readonly fixtures: Record<string, string>;
  private readonly outcomes: Record<string, StageRunOutcome[]>;
  private readonly faults: Record<string, DryRunFault[]>;

  constructor(options: DryRunOptions = {}) {
    this.fixtures = options.fixtures ?? {};
    this.outcomes = structuredClone(options.outcomes ?? {});
    this.faults = structuredClone(options.faults ?? {});
  }

  async checkAvailable(): Promise<RuntimeHealth> {
    return { available: true, supports_headless: true, max_concurrent: 8 };
  }

  async runStage(req: StageRunRequest): Promise<StageRunResult> {
    const emit = req.onEvent ?? (() => {});
    emit({ type: "started" });
    const result = await this.execute(req);
    // Reports what the runtime actually returned. A runtime that emits nothing
    // can be supervised only by process liveness, which cannot renew a lease
    // or record a checkpoint mid-run.
    if (result.outcome === "success") emit({ type: "completed" });
    else if (result.outcome === "cancelled") emit({ type: "interrupted", reason: "operator" });
    else emit({ type: "failed", error: { code: result.outcome, message: result.message ?? result.outcome } });
    return result;
  }

  private async execute(req: StageRunRequest): Promise<StageRunResult> {
    const fault = this.faults[req.unitKey]?.shift();
    if (fault === "throw") throw new Error(`scripted runtime throw for ${req.unitKey}`);
    if (fault === "omit_outputs" || fault === "unchanged_outputs") {
      return { outcome: "success", producedFiles: [] };
    }
    const scripted = this.outcomes[req.unitKey]?.shift();
    if (scripted && scripted !== "success") {
      return { outcome: scripted, producedFiles: [], message: `scripted ${scripted}` };
    }

    const produced: string[] = [];
    const fixturesRoot = path.join(req.workspaceDir, ".malaclaw", "fixtures");
    for (const output of req.outputs) {
      if (!isConcrete(output)) {
        if (!output.includes("*")) continue; // unresolved templates are never written
        for (const fixture of await fixtureFilesForGlob(fixturesRoot, req.unitKey, output)) {
          const filePath = resolveWithin(effectRoot(req), fixture.output);
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          await fs.writeFile(filePath, await expandFixture(fixture.content, req), "utf-8");
          produced.push(fixture.output);
        }
        continue;
      }
      // Never write outside the workspace, whatever the manifest says.
      const filePath = resolveWithin(effectRoot(req), output);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      // Workspace-provided fixtures let domain layers make dry runs satisfy
      // their own external validators without this runtime knowing anything
      // about them. Unit-scoped fixtures (units/<unitKey>/<output>) beat the
      // shared ones so loop rounds can produce different content — e.g. a
      // review scorecard that improves across quality-loop rounds.
      const unitFixture = await readIfExists(
        resolveWithin(path.join(fixturesRoot, "units", req.unitKey), output),
      );
      const workspaceFixture =
        unitFixture ?? (await readIfExists(resolveWithin(fixturesRoot, output)));
      const normalContent =
        this.fixtures[output] ??
        workspaceFixture ??
        (output.endsWith(".jsonl")
          ? "{}\n"
          : output.endsWith(".json")
          ? JSON.stringify({
              sections: [{ id: "section-1" }, { id: "section-2" }],
              chapters: [{ id: "chapter-1" }, { id: "chapter-2" }],
              items: [{ id: "item-1" }, { id: "item-2" }],
            }, null, 2)
          : null) ??
        `# dry-run artifact\nunit: ${req.unitKey}\nowner: ${req.owner}\n`;
      const resolvedContent = await expandFixture(normalContent, req);
      const content = fault === "empty_outputs"
        ? ""
        : fault === "truncated_json" && /\.jsonl?$/.test(output)
          ? '{"truncated":'
          : resolvedContent;
      await fs.writeFile(filePath, content, "utf-8");
      produced.push(output);
    }
    return { outcome: "success", producedFiles: produced };
  }
}
