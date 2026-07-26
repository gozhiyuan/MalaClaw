import fs from "node:fs/promises";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { Manifest } from "../../../dist/lib/schema.js";
import { validateWorkflowSemantics } from "../../../dist/lib/workflow/validate.js";
import { findCapabilityMismatches } from "../../../dist/lib/workflow/engine.js";
import { loadFlowState } from "../../../dist/lib/workflow/state.js";
import { resolveManifestPath } from "../../../dist/lib/paths.js";

/**
 * Workflow studio backend (plan tasks UI-7.2 through UI-7.5).
 *
 * `malaclaw.yaml` is the single source of truth: the studio round-trips that
 * file and holds no second graph representation. Every save runs the same
 * gauntlet the CLI does — strict schema parse, semantic validation, runtime
 * capability preflight — so the dashboard can never write a manifest the
 * engine would reject.
 */

export type StudioDiagnostic = { severity: "error" | "warning"; message: string; path?: string };
export type StudioPreflight = {
  valid: boolean;
  diagnostics: StudioDiagnostic[];
  /** Engine-normalized YAML: what would actually be written after defaults. */
  normalized?: string;
  diff: Array<{ kind: "same" | "added" | "removed"; text: string }>;
  /** Present when a durable run already exists for this workspace. */
  activeState?: { status: string; requiresChoice: boolean; reason: string };
};

export type SaveStrategy = "migrate" | "reopen" | "reset";

export async function readStudioDocument(projectDir?: string): Promise<{ yaml: string; path: string }> {
  const target = resolveManifestPath(projectDir);
  return { yaml: await fs.readFile(target, "utf8"), path: target };
}

function diagnosticsFromZod(error: unknown): StudioDiagnostic[] {
  const issues = (error as { issues?: Array<{ path?: unknown[]; message?: string }> }).issues;
  if (!Array.isArray(issues)) {
    return [{ severity: "error", message: error instanceof Error ? error.message : String(error) }];
  }
  return issues.map((issue) => ({
    severity: "error",
    message: issue.message ?? "invalid value",
    path: Array.isArray(issue.path) ? issue.path.join(".") : undefined,
  }));
}

/**
 * Validate a candidate manifest without touching disk.
 *
 * Ordering matters: a YAML syntax error must not be reported as a schema
 * error, and semantic checks are meaningless until the document parses. Each
 * stage returns early so the operator sees the first real problem rather than
 * a cascade of downstream noise.
 */
export async function preflightManifest(candidate: string, projectDir?: string): Promise<StudioPreflight> {
  const current = await readStudioDocument(projectDir).then((doc) => doc.yaml).catch(() => "");

  let parsed: unknown;
  try { parsed = parseYaml(candidate); } catch (error) {
    return { valid: false, diagnostics: [{ severity: "error", message: `YAML syntax: ${error instanceof Error ? error.message : String(error)}` }], diff: [] };
  }

  let manifest: ReturnType<typeof Manifest.parse>;
  try { manifest = Manifest.parse(parsed); } catch (error) {
    return { valid: false, diagnostics: diagnosticsFromZod(error), diff: [] };
  }

  const diagnostics: StudioDiagnostic[] = [];
  if (manifest.workflow) {
    // Owner existence is checked against *resolved packs* at install time,
    // which needs a full manifest resolve. Seeding with the owners the
    // workflow itself declares keeps this preflight fast and avoids reporting
    // false "unknown owner" errors while still running every artifact,
    // graph, and condition check.
    const owners = collectDeclaredOwners(manifest.workflow);
    const semantics = validateWorkflowSemantics(manifest.workflow, owners);
    for (const message of semantics.errors) diagnostics.push({ severity: "error", message });
    for (const message of semantics.warnings) diagnostics.push({ severity: "warning", message });
    // A capability mismatch is a warning, not an error: the operator may be
    // authoring for a runtime that is not installed on this machine.
    for (const message of findCapabilityMismatches(manifest.workflow, manifest.runtime ?? "openclaw")) {
      diagnostics.push({ severity: "warning", message });
    }
  }

  const normalized = stringifyYaml(manifest);
  const activeState = await describeActiveState(projectDir);
  return {
    valid: !diagnostics.some((item) => item.severity === "error"),
    diagnostics,
    normalized,
    diff: diffLines(current.split("\n"), normalized.split("\n")),
    ...(activeState ? { activeState } : {}),
  };
}

/** Every owner named anywhere in the workflow, including nested steps. */
function collectDeclaredOwners(workflow: unknown): Set<string> {
  const owners = new Set<string>();
  const walk = (nodes: unknown) => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const stage = node as { owner?: unknown; stages?: unknown; steps?: unknown; actions?: unknown };
      if (typeof stage.owner === "string") owners.add(stage.owner);
      walk(stage.stages); walk(stage.steps); walk(stage.actions);
    }
  };
  walk((workflow as { stages?: unknown }).stages);
  return owners;
}

/** Editing a workflow that already has durable state is not a free action. */
async function describeActiveState(projectDir?: string): Promise<StudioPreflight["activeState"] | undefined> {
  try {
    const state = await loadFlowState(projectDir ?? process.cwd());
    if (!state) return undefined;
    const settled = ["completed", "cancelled"].includes(state.status);
    return {
      status: state.status,
      requiresChoice: !settled,
      reason: settled
        ? "This run has settled; saving affects the next run only."
        : "A durable run already exists. Choose how existing unit state should be treated before saving.",
    };
  } catch { return undefined; }
}

/**
 * Write only after re-running preflight against the exact bytes being saved.
 * Re-validating here (rather than trusting the client's earlier preflight)
 * closes the window where the operator edits after previewing a diff.
 */
export async function saveManifest(candidate: string, options: { strategy?: SaveStrategy; confirmed: boolean }, projectDir?: string): Promise<{ path: string; strategy?: SaveStrategy }> {
  if (!options.confirmed) throw Object.assign(new Error("Saving a workflow requires explicit confirmation"), { statusCode: 400 });
  const preflight = await preflightManifest(candidate, projectDir);
  if (!preflight.valid) {
    throw Object.assign(new Error(`Refusing to write an invalid manifest:\n${preflight.diagnostics.filter((item) => item.severity === "error").map((item) => `  - ${item.message}`).join("\n")}`), { statusCode: 422 });
  }
  if (preflight.activeState?.requiresChoice && !options.strategy) {
    throw Object.assign(new Error("This workspace has an active run; choose migrate, reopen, or reset before saving"), { statusCode: 409 });
  }

  const target = resolveManifestPath(projectDir);
  // Write the normalized document so what the engine parses is what the
  // operator previewed in the diff.
  await fs.writeFile(target, preflight.normalized!, "utf8");
  return { path: target, ...(options.strategy ? { strategy: options.strategy } : {}) };
}

/** Longest-common-subsequence line diff, mirroring the client's TextDiff. */
export function diffLines(before: string[], after: string[]): StudioPreflight["diff"] {
  const table: number[][] = Array.from({ length: before.length + 1 }, () => new Array(after.length + 1).fill(0));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table[i][j] = before[i] === after[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const rows: StudioPreflight["diff"] = [];
  let i = 0; let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) { rows.push({ kind: "same", text: before[i] }); i += 1; j += 1; }
    else if (table[i + 1][j] >= table[i][j + 1]) { rows.push({ kind: "removed", text: before[i] }); i += 1; }
    else { rows.push({ kind: "added", text: after[j] }); j += 1; }
  }
  while (i < before.length) { rows.push({ kind: "removed", text: before[i] }); i += 1; }
  while (j < after.length) { rows.push({ kind: "added", text: after[j] }); j += 1; }
  return rows;
}

/**
 * Module palette (plan task UI-7.4). Entries describe stage shapes the SDK
 * already supports, so inserting one produces ordinary validated YAML rather
 * than a studio-only construct.
 */
export type PaletteEntry = { id: string; label: string; description: string; snippet: Record<string, unknown> };

export function modulePalette(): PaletteEntry[] {
  return [
    { id: "agent-stage", label: "Agent stage", description: "One harness worker producing declared artifacts.", snippet: { id: "analyze", owner: "architect", runtime: "codex", outputs: ["reports/analysis.md"] } },
    { id: "script-stage", label: "Script stage", description: "Deterministic command; the default for anything verifiable.", snippet: { id: "build", owner: "automation", runtime: "script", command: { cmd: "node", args: ["scripts/build.mjs"] }, outputs: ["build/report.json"] } },
    { id: "human-review", label: "Human review", description: "Pause for a typed operator decision before continuing.", snippet: { id: "approve", owner: "architect", requires_human_approval: true, inputs: ["reports/analysis.md"], outputs: ["reports/approval.md"] } },
    { id: "foreach", label: "Foreach fan-out", description: "Bounded parallel work over a declared item list.", snippet: { type: "foreach", id: "per_item", foreach: "reports/items.list", item_name: "item", max_parallel: 2, steps: [{ id: "process", owner: "automation", runtime: "script", command: { cmd: "true", args: [] }, outputs: ["reports/{{item.id}}.json"] }] } },
    { id: "loop", label: "Bounded loop", description: "Repeat until a metric threshold, never unbounded.", snippet: { type: "loop", id: "quality_loop", max_rounds: 3, stop_when: "review_score >= 8", on_exhaustion: "fail", stages: [{ id: "revise", owner: "editor", runtime: "codex", outputs: ["reports/revision.md"] }] } },
    { id: "remote-job", label: "Remote job", description: "Durable submit/status/collect against a compute adapter.", snippet: { id: "train", owner: "methodologist", runtime: "remote-job", command: { cmd: "python3", args: ["adapters/modal/adapter.py"] }, outputs: ["results/raw-results.json"] } },
  ];
}
