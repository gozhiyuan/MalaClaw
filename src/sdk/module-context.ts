import type {
  ActionDispatchInput,
  ActionInput,
  CommandInput,
  ForeachInput,
  LoopInput,
  StageInput,
  StageObject,
  StepInput,
} from "./types.js";
import {
  action as buildAction,
  agentStage as buildAgentStage,
  humanReview as buildHumanReview,
  remoteJobStage as buildRemoteJobStage,
  scriptStage as buildScriptStage,
  stage as buildStage,
  step as buildStep,
} from "./builders/stage.js";
import { foreachStage as buildForeachStage } from "./builders/foreach.js";
import { loopStage as buildLoopStage } from "./builders/loop.js";
import { actionDispatchStage as buildActionDispatchStage } from "./builders/action-dispatch.js";

/** Stage ids must stay filesystem-safe: they become unit keys, prompt files and
 *  log file names. `_` is the namespace separator because it is legal in the
 *  id pattern and reads clearly in `evidence_audit_build_ledger`. */
export const NAMESPACE_SEPARATOR = "_";

/**
 * What a module may use to build its stages.
 *
 * Every builder here namespaces the stage id automatically, which is what makes
 * a module safely reusable twice in one workflow. A module never sees or sets a
 * global id, so it cannot collide with another instance or with hand-written
 * stages by accident.
 */
export type ModuleContext = {
  readonly moduleId: string;
  readonly moduleVersion: string;
  /** Instance name for this use of the module — the id namespace. */
  readonly instanceId: string;

  /** Namespace a local id. `ctx.id("audit")` → `"citation_audit_audit"`. */
  id(localId: string): string;

  stage(input: StageInput): StageObject;
  agent(input: StageInput & { runtime?: string }): StageObject;
  script(input: StageInput & { command: CommandInput }): StageObject;
  remoteJob(input: StageInput & { command: CommandInput }): StageObject;
  humanReview(input: StageInput): StageObject;
  foreach(input: ForeachInput): StageObject;
  loop(input: LoopInput): StageObject;
  actionDispatch(input: ActionDispatchInput): StageObject;

  /** Inner foreach steps are namespaced by their parent stage, so their local
   *  ids are left alone. */
  step(input: StepInput): StageObject;
  /** Catalog actions are referenced by name from dispatch stages, so they are
   *  namespaced like stages. */
  action(input: ActionInput): StageObject;
};

export type ModuleContextOptions = {
  moduleId: string;
  moduleVersion: string;
  instanceId: string;
};

function namespaced(instanceId: string, localId: string): string {
  return `${instanceId}${NAMESPACE_SEPARATOR}${localId}`;
}

export function createModuleContext(options: ModuleContextOptions): ModuleContext {
  const { moduleId, moduleVersion, instanceId } = options;
  const id = (localId: string): string => namespaced(instanceId, localId);

  // Rewrite the id, and the ids of nested children that this builder owns.
  const withNamespacedId = <T extends { id: string }>(input: T): T => ({ ...input, id: id(input.id) });

  return {
    moduleId,
    moduleVersion,
    instanceId,
    id,

    stage: (input) => buildStage(withNamespacedId(input)),
    agent: (input) => buildAgentStage(withNamespacedId(input)),
    script: (input) => buildScriptStage(withNamespacedId(input)),
    remoteJob: (input) => buildRemoteJobStage(withNamespacedId(input)),
    humanReview: (input) => buildHumanReview(withNamespacedId(input)),
    foreach: (input) => buildForeachStage(withNamespacedId(input)),
    loop: (input) => buildLoopStage(withNamespacedId(input)),
    actionDispatch: (input) => buildActionDispatchStage(withNamespacedId(input)),

    step: (input) => buildStep(input),
    action: (input) => buildAction(withNamespacedId(input)),
  };
}
