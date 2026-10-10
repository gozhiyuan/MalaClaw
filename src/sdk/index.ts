import sdkPath from "node:path";
import { fileURLToPath } from "node:url";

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
  artifactStage,
  agentStage,
  humanReview,
  remoteJobStage,
  scriptStage,
  stage,
  step,
  DEFAULT_REVIEW_OWNER,
  DEFAULT_SCRIPT_OWNER,
} from "./builders/stage.js";
export type { ArtifactStageInput } from "./builders/stage.js";
export { foreachStage } from "./builders/foreach.js";
export { loopStage } from "./builders/loop.js";
export { actionDispatchStage } from "./builders/action-dispatch.js";

export { defineModule } from "./define-module.js";
export type { WorkflowModule } from "./define-module.js";
export type { ArtifactPort, ModuleArtifacts } from "./define-module.js";
export { moduleInstance, composeModules } from "./compose-modules.js";
export type { ModuleInstance } from "./compose-modules.js";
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

/** The wire-contract surface, exported so a domain layer validates its compiled
 * criteria and emitted envelopes against the ENGINE's schemas and arithmetic
 * rather than against a second copy of them. Two implementations of one
 * contract is how the two repositories drift apart while both pass their own
 * tests. */
export { Criterion, MustImprove, MetricCriterion, VerificationCriterion } from "../lib/schema.js";
export { MeasurementEnvelope } from "../lib/workflow/measurements.js";
export { satisfies, closedGapFraction, absoluteProgress, evaluateContract } from "../lib/workflow/acceptance.js";
/** The kernel's own input-digest arithmetic, exported so a domain measurement
 * identifies its inputs the way the engine does. Hashing declared paths with
 * `readFile` treats a directory as absent, which is exactly how a digest over
 * `chapters/` stopped moving when the chapters did. */
export { declaredReadsDigest } from "../lib/workflow/engine.js";
export { matchesEnvelope } from "../lib/schema.js";
export { ContractOutcome, ExecutionOutcome, contractAction, executionAction } from "../lib/workflow/outcomes.js";

/** The dispatch protocol, exported so a domain layer returns exactly what the
 * kernel can parse.
 *
 * `MaterializationResult` is the union of both legitimate answers: work this
 * engine can run, or a blocker only an operator can clear. A domain layer that
 * declared `Promise<ActionInstance>` and returned a blocker would type-check on
 * its own and fail at the boundary. */
export {
  ActionInstance, OperatorRequiredBlocker, MaterializationResult,
  PreDispatchVerdict, CostEstimate, affordable,
  parseActionInstance, parseMaterializationResult,
  // The corrective loop's two other wire types. `DiagnosisResult` is what the
  // kernel PARSES and dispatches on, so a domain diagnosis schema that drifts
  // from it produces a decision the engine will refuse; `AttemptOutcome` is
  // what the kernel hands back after judging, so the domain's attempt ledger
  // records what actually happened rather than what was attempted.
  DiagnosisResult, DIAGNOSIS_DECISIONS, AttemptOutcome, outsideEnvelope,
} from "../lib/workflow/dispatch-protocol.js";

/** Absolute path to the shipped conformance corpus.
 *
 * Resolved from this module's own location, so it works from `dist/` in an
 * installed package: a source-tree path resolves to nothing once MalaClaw is a
 * dependency, which is exactly how the consumer ends up testing against its own
 * copy of the fixtures instead of the shipped ones. */
export function wireContractFixtureDir(version = "v1"): string {
  return sdkPath.join(fileURLToPath(new URL("../../fixtures/wire-contract", import.meta.url)), version);
}
