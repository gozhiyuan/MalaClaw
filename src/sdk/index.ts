/**
 * MalaClaw authoring SDK.
 *
 * A typed, ergonomic way to author the execution IR that `malaclaw.yaml`
 * already expresses. This is an AUTHORING layer only: it emits the same
 * canonical YAML, and every result is validated by the same strict Zod schemas
 * the engine uses. There is no second execution path and no second schema.
 *
 * ```typescript
 * import { defineWorkflow, agentStage, humanReview, scriptStage } from "malaclaw/sdk";
 *
 * export default defineWorkflow({
 *   id: "repository-report",
 *   stages: [
 *     agentStage({ id: "analyze", owner: "architect", runtime: "codex",
 *                  outputs: ["reports/architecture.json"] }),
 *     humanReview({ id: "approve_analysis", inputs: ["reports/architecture.json"] }),
 *     scriptStage({ id: "publish", command: ["node", "scripts/publish.mjs"],
 *                   outputs: ["build/report.pdf"] }),
 *   ],
 * });
 * ```
 *
 * Not yet published as `@malaclaw/sdk`: it stabilizes against golden IR
 * fixtures inside this repository first. See docs/workflow-ir.md.
 */

export { defineWorkflow } from "./define-workflow.js";
export type { DefinedWorkflow, ManifestOptions } from "./define-workflow.js";

export {
  action,
  agentStage,
  humanReview,
  remoteJobStage,
  scriptStage,
  stage,
  step,
  DEFAULT_REVIEW_OWNER,
  DEFAULT_SCRIPT_OWNER,
} from "./builders/stage.js";
export { foreachStage } from "./builders/foreach.js";
export { loopStage } from "./builders/loop.js";
export { actionDispatchStage } from "./builders/action-dispatch.js";

export { defineModule } from "./define-module.js";
export type { WorkflowModule } from "./define-module.js";
export { useModule } from "./expand-modules.js";
export type { UseModuleOptions } from "./expand-modules.js";
export { createModuleContext, NAMESPACE_SEPARATOR } from "./module-context.js";
export type { ModuleContext } from "./module-context.js";
export { composeWorkflow } from "./compose.js";
export type { StageGroup } from "./compose.js";
export { subflow } from "./builders/subflow.js";

export { emitManifestYaml, emitWorkflowYaml } from "./emit-yaml.js";
export type { EmitOptions } from "./emit-yaml.js";

export type {
  ActionDispatchInput,
  ActionInput,
  CommandInput,
  ForeachInput,
  LoopInput,
  RetryInput,
  StageInput,
  StageObject,
  StepInput,
  WorkflowInput,
} from "./types.js";
