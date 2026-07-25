import type { StageObject } from "../types.js";
import { createModuleContext, type ModuleContext } from "../module-context.js";

/**
 * Namespace a group of stages without declaring a full module.
 *
 * Useful for splitting one large workflow into readable sections, or for
 * reusing a fragment twice inside a single file, when a versioned, separately
 * configured module would be overkill:
 *
 * ```typescript
 * ...subflow("intake", (ctx) => [
 *   ctx.agent({ id: "collect", owner: "researcher", outputs: ["sources.jsonl"] }),
 *   ctx.script({ id: "gate", owner: "pm", command: ["node", "gate.mjs"] }),
 * ]),
 * ```
 *
 * yields stage ids `intake_collect` and `intake_gate`. Namespacing applies to
 * stage ids only — artifact paths are untouched, so producer/consumer wiring
 * across subflows keeps working.
 */
export function subflow(
  namespace: string,
  build: (context: ModuleContext) => readonly StageObject[],
): StageObject[] {
  const context = createModuleContext({
    moduleId: namespace,
    moduleVersion: "0.0.0",
    instanceId: namespace,
  });
  const stages = build(context);
  if (stages.length === 0) throw new Error(`subflow "${namespace}" produced no stages.`);
  return [...stages];
}
