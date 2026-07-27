import type { StageObject } from "./types.js";
import type { WorkflowModule } from "./define-module.js";
import { createModuleContext, NAMESPACE_SEPARATOR } from "./module-context.js";

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export type UseModuleOptions<TConfig> = {
  /** Instance name, and therefore the stage-id namespace. Defaults to the
   *  module id with hyphens converted to underscores. Required — in practice —
   *  when using the same module twice in one workflow. */
  as?: string;
  config?: TConfig;
};

function defaultInstanceId(moduleId: string): string {
  return moduleId.replace(/-/g, NAMESPACE_SEPARATOR);
}

/**
 * Expand a module into ordinary stages.
 *
 * The returned stages are indistinguishable from hand-written ones. This is the
 * whole point: the runtime gains no new concepts, so modules cannot introduce a
 * second scheduling or validation path.
 */
export function useModule<TConfig>(
  module: WorkflowModule<TConfig>,
  options: UseModuleOptions<TConfig> = {},
): StageObject[] {
  const instanceId = options.as ?? defaultInstanceId(module.id);
  if (!INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new Error(
      `Module instance name "${instanceId}" must start alphanumeric and contain ` +
      "only letters, digits, _ or - (it becomes part of stage ids).",
    );
  }

  let config: TConfig;
  try {
    config = module.config.parse(options.config ?? {});
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Module "${module.id}" received invalid config:\n${detail}`);
  }

  const context = createModuleContext({
    moduleId: module.id,
    moduleVersion: module.version,
    instanceId,
  });

  const stages = module.stages(context, config);
  if (stages.length === 0) {
    throw new Error(`Module "${module.id}" (as "${instanceId}") produced no stages.`);
  }

  // A module must stay inside its namespace. Without this, a module could emit
  // a bare id, silently colliding with a hand-written stage or with a second
  // instance of itself — exactly the collision namespacing exists to prevent.
  const prefix = `${instanceId}${NAMESPACE_SEPARATOR}`;
  for (const stage of stages) {
    const id = stage.id;
    if (typeof id !== "string" || !id.startsWith(prefix)) {
      throw new Error(
        `Module "${module.id}" produced stage id "${String(id)}" outside its namespace ` +
        `"${prefix}". Build stages with the provided context (ctx.stage, ctx.script, …) ` +
        "so ids are namespaced.",
      );
    }
  }

  return [...stages];
}
