import { Manifest, WorkflowDef } from "../lib/schema.js";
import { validateWorkflowSemantics, type WorkflowValidationResult } from "../lib/workflow/validate.js";
import type { StageObject, WorkflowInput } from "./types.js";
import { prune } from "./builders/stage.js";
import { SUPPORTED_IR_VERSION } from "../lib/workflow/validate.js";

export type ManifestOptions = {
  /** Project id. Defaults to the `id` given to defineWorkflow(). */
  id?: string;
  name?: string;
  description?: string;
  /** Explicit workflow owners. The engine validates owners without provisioning them. */
  attachedAgents?: readonly string[];
};

export type DefinedWorkflow = {
  /** Project id, if one was declared. Never part of the IR. */
  readonly id?: string;
  /** Minimal authored form — what the emitter writes. */
  readonly source: Record<string, unknown>;
  /** Strictly parsed, default-applied IR. */
  readonly workflow: WorkflowDef;
  /** Full project manifest wrapping the workflow. */
  manifest(options?: ManifestOptions): Manifest;
  /** Semantic validation against the owners the project actually provides. */
  validate(availableOwnerIds: Iterable<string>): WorkflowValidationResult;
  /** Every owner this workflow references, including catalog actions. */
  owners(): string[];
};

function collectOwners(stages: readonly StageObject[], into: Set<string>): void {
  for (const stage of stages) {
    const owner = stage.owner;
    if (typeof owner === "string") into.add(owner);
    if (Array.isArray(stage.steps)) collectOwners(stage.steps as StageObject[], into);
    if (Array.isArray(stage.stages)) collectOwners(stage.stages as StageObject[], into);
  }
}

/**
 * Validate an authored workflow and return both its minimal source form and
 * its parsed IR.
 *
 * The parse is deliberately not optional: a builder may supply ergonomic
 * defaults, but it must never be able to produce something the engine would
 * reject. Authoring errors surface here, at compile time, rather than as a
 * mid-run failure after provider spend.
 */
export function defineWorkflow(input: WorkflowInput): DefinedWorkflow {
  const { id, name, description, attachedAgents, stages, tool_catalog, ...workflowFields } = input;

  if (stages.length === 0) throw new Error("a workflow needs at least one stage");

  const source = prune({
    // The compiler always emits the IR generation it targets. An authored
    // workflow never states this: authors describe work, not which engine
    // generation will run it, and letting them set it would let a stale
    // authoring file claim a compatibility it does not have.
    ir_version: SUPPORTED_IR_VERSION,
    ...workflowFields,
    tool_catalog: tool_catalog === undefined ? undefined : [...tool_catalog],
    stages: [...stages],
  });

  let workflow: WorkflowDef;
  try {
    workflow = WorkflowDef.parse(source);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `defineWorkflow(${id ? `"${id}"` : "…"}) produced an invalid workflow:\n${detail}`,
    );
  }

  return {
    id,
    source,
    workflow,
    manifest(options: ManifestOptions = {}): Manifest {
      const projectId = options.id ?? id;
      const projectName = options.name ?? name;
      const projectDescription = options.description ?? description;
      const project = prune({
        id: projectId,
        name: projectName,
        description: projectDescription,
        attached_agents: options.attachedAgents ? [...options.attachedAgents] : attachedAgents ? [...attachedAgents] : undefined,
      });
      return Manifest.parse(prune({
        version: 1,
        project: Object.keys(project).length > 0 ? project : undefined,
        workflow: source,
      }));
    },
    validate(availableOwnerIds: Iterable<string>): WorkflowValidationResult {
      return validateWorkflowSemantics(workflow, new Set(availableOwnerIds));
    },
    owners(): string[] {
      const owners = new Set<string>();
      collectOwners(stages, owners);
      collectOwners(tool_catalog ?? [], owners);
      return [...owners].sort();
    },
  };
}
