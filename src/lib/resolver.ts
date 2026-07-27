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

  const { errors, warnings } = validateWorkflowSemantics(
    manifest.workflow,
    new Set(project.attachedAgents),
  );
  if (errors.length > 0) {
    throw new Error(`Workflow validation failed:\n${errors.map((error) => `  - ${error}`).join("\n")}`);
  }
  workflowWarnings.push(...warnings);
  return { project, workflow: manifest.workflow, workflowWarnings };
}
