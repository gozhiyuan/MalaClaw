import type { ArtifactPort, WorkflowModule } from "./define-module.js";
import { useModule, type UseModuleOptions } from "./expand-modules.js";
import { defineWorkflow } from "./define-workflow.js";
import type { StageObject } from "./types.js";

/** A configured module is captured without erasing its configuration type. */
export function moduleInstance<T>(module: WorkflowModule<T>, options: UseModuleOptions<T> = {}) {
  return { id: module.id, artifacts: module.artifacts, expand: () => useModule(module, options) };
}

export type ModuleInstance = ReturnType<typeof moduleInstance>;

function concrete(port: ArtifactPort): void {
  // Use the IR's path validation, not a second path grammar.
  defineWorkflow({ stages: [{ id: "port", owner: "automation", inputs: [port.path],
    outputs: [{ path: port.path, ...(port.schema_ref ? { schema_ref: port.schema_ref } : {}) }] }] });
  if (/[\*?{}[\]]/.test(port.path) || port.path.endsWith("/")) {
    throw new Error(`checked module port ${port.path} must name a concrete artifact`);
  }
}

/** Compile-time wiring for straight-line modules, with no new runtime IR.
 * Schema identities must agree; this does NOT prove structural equivalence
 * between two different JSON schemas or scientific correctness of an artifact.
 * Dynamic/conditional modules use ordinary composition and engine validation
 * rather than a static check falsely promising their outputs will exist. */
export function composeModules(options: {
  externalInputs?: readonly ArtifactPort[];
  modules: readonly ModuleInstance[];
}): StageObject[] {
  const available = new Map<string, ArtifactPort>();
  for (const port of options.externalInputs ?? []) {
    concrete(port);
    if (available.has(port.path)) throw new Error(`duplicate external artifact ${port.path}`);
    available.set(port.path, port);
  }
  const stages: StageObject[] = [];
  for (const instance of options.modules) {
    if (!instance.artifacts) throw new Error(`module ${instance.id} needs an artifacts interface for checked composition`);
    const expanded = instance.expand();
    const parsed = defineWorkflow({ stages: expanded }).workflow.stages;
    const local = new Map(available);
    const declaredInputs = new Map<string, ArtifactPort>();
    for (const input of instance.artifacts.inputs) {
      concrete(input);
      if (declaredInputs.has(input.path)) throw new Error(`module ${instance.id} has duplicate input ${input.path}`);
      declaredInputs.set(input.path, input);
      const source = available.get(input.path);
      if (!source) throw new Error(`module ${instance.id}: missing producer or external input for ${input.path}`);
      if (input.schema_ref && source.schema_ref !== input.schema_ref) {
        throw new Error(`module ${instance.id}: schema mismatch for ${input.path}; expected ${input.schema_ref}, got ${source.schema_ref ?? "untyped"}`);
      }
    }
    const produced = new Map<string, ArtifactPort>();
    for (const unit of parsed) {
      if ((unit.type && unit.type !== "stage") || unit.enabled === false || unit.when || unit.skippable) {
        throw new Error(`module ${instance.id}: checked composition requires enabled straight-line stages`);
      }
      // Narrowing on type alone is insufficient for the optional stage tag.
      if ("stages" in unit || "steps" in unit || "plan_path" in unit) {
        throw new Error(`module ${instance.id}: dynamic composition needs engine validation`);
      }
      for (const input of unit.inputs) {
        if (!produced.has(input) && !declaredInputs.has(input)) {
          throw new Error(`module ${instance.id}: undeclared interface input ${input} in ${unit.id}`);
        }
        if (!local.has(input)) throw new Error(`module ${instance.id}: ${unit.id} reads ${input} before its producer`);
      }
      for (const output of unit.outputs) {
        const port = { path: output, schema_ref: unit.output_contracts?.[output]?.schema_ref };
        local.set(output, port);
        produced.set(output, port);
      }
    }
    const exported = new Set<string>();
    for (const output of instance.artifacts.outputs) {
      concrete(output);
      if (exported.has(output.path)) throw new Error(`module ${instance.id} has duplicate output ${output.path}`);
      exported.add(output.path);
      const actual = produced.get(output.path);
      if (!actual || output.schema_ref && actual.schema_ref !== output.schema_ref) {
        throw new Error(`module ${instance.id}: promised output ${output.path} is absent or has a different schema`);
      }
      if (available.has(output.path)) throw new Error(`module ${instance.id}: duplicate producer for ${output.path}; use explicit ordinary composition for in-place repair`);
      available.set(output.path, actual);
    }
    stages.push(...expanded);
  }
  // Canonical parse catches cross-module id collisions too.
  defineWorkflow({ stages });
  return stages;
}
