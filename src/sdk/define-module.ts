import type { z } from "zod";
import type { StageObject } from "./types.js";
import type { ModuleContext } from "./module-context.js";

export type ArtifactPort = { path: string; schema_ref?: string };
export type ModuleArtifacts = {
  inputs: readonly ArtifactPort[];
  outputs: readonly ArtifactPort[];
};

/**
 * A reusable, compile-time expandable group of stages.
 *
 * Modules exist to stop domain compilers (MrMaLiang and friends) from
 * hand-constructing the same stage fragments repeatedly. They are deliberately
 * NOT a runtime feature:
 *
 *  - Expansion happens while authoring, before `WorkflowDef.parse()`.
 *  - The engine receives an ordinary, fully validated workflow and cannot tell
 *    a module-produced stage from a hand-written one.
 *  - There is no runtime module import, no dynamic loading, and no way for a
 *    module to mutate the graph while a flow is running.
 *  - Capability preflight therefore runs after expansion, on real stages.
 */
export type WorkflowModule<TConfig> = {
  /** Stable module identity, e.g. "citation-audit". */
  id: string;
  /** Semver of the module's stage contract. */
  version: string;
  /** Zod schema for the module's configuration. */
  config: z.ZodType<TConfig>;
  /** Artifacts the module expects to already exist. Documentation for callers. */
  inputs?: readonly string[];
  /** Artifacts the module promises to produce. Documentation for callers. */
  outputs?: readonly string[];
  /** Opt-in checked interface. Concrete artifacts only: wildcard/dynamic
   * dependencies still belong to the expanded IR and engine validation. */
  artifacts?: ModuleArtifacts;
  /** Runtime capabilities the module's stages need, for human review. The
   *  engine still derives real requirements from the expanded stages. */
  requiredCapabilities?: readonly string[];
  /** Build the module's stages. Ids come from `context`, already namespaced. */
  stages(context: ModuleContext, config: TConfig): readonly StageObject[];
};

const MODULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:[-+].*)?$/;

/**
 * Declare a reusable module.
 *
 * Validation happens here so a malformed module fails when it is defined,
 * rather than producing a confusing error deep inside someone else's workflow.
 */
export function defineModule<TConfig>(definition: WorkflowModule<TConfig>): WorkflowModule<TConfig> {
  if (!MODULE_ID_PATTERN.test(definition.id)) {
    throw new Error(
      `Module id "${definition.id}" must be lowercase alphanumeric with hyphens ` +
      "(it becomes part of stage ids, which become filenames).",
    );
  }
  if (!SEMVER_PATTERN.test(definition.version)) {
    throw new Error(`Module "${definition.id}" version "${definition.version}" must be semver.`);
  }
  if (typeof definition.stages !== "function") {
    throw new Error(`Module "${definition.id}" must provide a stages() function.`);
  }
  for (const capability of definition.requiredCapabilities ?? []) {
    if (capability.trim().length === 0) {
      throw new Error(`Module "${definition.id}" declares an empty requiredCapabilities entry.`);
    }
  }
  return definition;
}
