import { Manifest as ManifestSchema, type Manifest, type WorkflowDef } from "./schema.js";
import { validateWorkflowSemantics } from "./workflow/validate.js";
import { resolveProjectMeta, type ResolvedProjectMeta } from "./project-meta.js";

export type ResolveResult = {
  project: ResolvedProjectMeta;
  workflow?: WorkflowDef;
  workflowWarnings: string[];
};

/**
 * Normalize a manifest and validate the durable workflow contract.
 *
 * Owners are intentionally declared by the project itself. MalaClaw executes
 * stage runtimes; it no longer installs a catalog of vendor-specific agents,
 * packs, or skills.
 */
export async function resolveManifest(
  manifest: Manifest,
  opts: { projectDir?: string } = {},
): Promise<ResolveResult> {
  manifest = ManifestSchema.parse(manifest);
  const project = resolveProjectMeta(manifest.project, opts.projectDir);
  const workflowWarnings: string[] = [];

  if (!manifest.workflow) return { project, workflowWarnings };

  const { errors, warnings, underspecified } = validateWorkflowSemantics(
    manifest.workflow,
    new Set(project.attachedAgents),
  );
  if (errors.length > 0) {
    throw new Error(`Workflow validation failed:\n${errors.map((error) => `  - ${error}`).join("\n")}`);
  }
  workflowWarnings.push(...warnings);
  // Summarised rather than listed one line per unit: a workflow midway through
  // declaring its envelopes has dozens, and fifty lines an operator scrolls
  // past is the same as no line at all. The count is the number that matters,
  // and `flow validate --verbose` prints them.
  if (underspecified.length > 0) {
    workflowWarnings.push(
      `${underspecified.length} unit(s) declare outputs but no kind/owns/writes, so they run ` +
      `unisolated and their undeclared writes cannot be detected; ` +
      `set workflow.require_declared_effects once every one of them declares an envelope`);
  }
  return { project, workflow: manifest.workflow, workflowWarnings };
}
