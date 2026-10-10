import type { WorkflowCommand } from "../../lib/schema.js";
import type {
  ActionInput,
  CommandInput,
  RetryInput,
  StageInput,
  StageObject,
  StepInput,
} from "../types.js";

/** Ergonomic defaults for builders whose stage kind implies a role. They are
 *  overridable and must still name an agent that exists in the project's
 *  teams — semantic validation checks owners separately. */
export const DEFAULT_SCRIPT_OWNER = "automation";
export const DEFAULT_REVIEW_OWNER = "reviewer";

export function normalizeCommand(command: CommandInput): WorkflowCommand {
  if (Array.isArray(command)) {
    const [cmd, ...args] = command;
    if (typeof cmd !== "string" || cmd.length === 0) {
      throw new Error("command array must start with the executable name");
    }
    return { cmd, args: [...args] };
  }
  const object = command as { cmd: string; args?: readonly string[] };
  return { cmd: object.cmd, args: [...(object.args ?? [])] };
}

export function normalizeRetry(retry: RetryInput): { max_attempts: number } {
  return typeof retry === "number" ? { max_attempts: retry } : { max_attempts: retry.max_attempts };
}

/** Drop keys the author never set so emitted YAML stays minimal. Explicit
 *  empty arrays and `false` are preserved — they are meaningful choices. */
export function prune(object: Record<string, unknown>): StageObject {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) output[key] = value;
  }
  return output;
}

/** Shared normalization for anything built from workUnitFields.
 *  `id` and `owner` are emitted first so generated YAML reads like the
 *  hand-written YAML in docs and fixtures. */
function workUnit(input: StageInput | StepInput | ActionInput, ownerFallback?: string): StageObject {
  const { id, command, retry, owner, ...rest } = input as StageInput & Record<string, unknown>;
  // `outputs` deliberately stays inside `rest` so it keeps the key position the
  // author wrote it in. Lifting it out would reorder every emitted manifest and
  // bury a real contract change in thousands of lines of key churn.
  return prune({
    id,
    owner: owner ?? ownerFallback,
    ...rest,
    command: command === undefined ? undefined : normalizeCommand(command),
    retry: retry === undefined ? undefined : normalizeRetry(retry),
  });
}

/** A normal stage. `type: stage` is left implicit — the schema treats it as
 *  optional and omitting it keeps hand-written and generated YAML identical. */
export function stage(input: StageInput): StageObject {
  return workUnit(input);
}

/** A stage run by an agentic harness (codex, claude-code, an API runtime). */
export function agentStage(input: StageInput & { runtime?: string }): StageObject {
  return workUnit(input);
}

export type ArtifactStageInput = Omit<StageInput, "kind" | "reads" | "owns" | "writes"> & {
  kind?: "mutation" | "measurement";
  /** Transitive helper/tool dependencies not already named by artifact inputs. */
  additionalReads?: readonly string[];
  /** Side effects, intermediates and optional outputs beyond promised outputs. */
  additionalWrites?: readonly string[];
};

/** Declare each promised artifact once. This is an opt-in authoring helper,
 * not inferred permissions: additional effects must still be stated and tested
 * at task isolation/commit. Existing builders keep their exact semantics. */
export function artifactStage(input: ArtifactStageInput): StageObject {
  const { additionalReads = [], additionalWrites = [], ...fields } = input;
  if (fields.kind !== undefined && fields.kind !== "mutation" && fields.kind !== "measurement") {
    throw new Error("artifactStage requires a transactional mutation or measurement kind");
  }
  const outputs = fields.outputs ?? [];
  const outputPaths = outputs.map((output) => typeof output === "string" ? output : output.path);
  const schemas = outputs.flatMap((output) => typeof output !== "string" && output.schema_ref ? [output.schema_ref] : []);
  const reads = [...new Set([
    ...(fields.inputs ?? []), ...(fields.optional_inputs ?? []),
    ...(fields.skills ?? []), ...(fields.image_inputs ?? []), ...schemas, ...additionalReads,
  ])];
  const effects = [...new Set([...outputPaths, ...additionalWrites])];
  return workUnit({ kind: "mutation", ...fields, reads, owns: effects, writes: effects });
}

/** A deterministic stage: the declared command owns the artifact. */
export function scriptStage(input: StageInput & { command: CommandInput }): StageObject {
  return workUnit({ runtime: "script", ...input }, DEFAULT_SCRIPT_OWNER);
}

/** A stage submitted to a durable remote adapter. */
export function remoteJobStage(input: StageInput & { command: CommandInput }): StageObject {
  return workUnit({ runtime: "remote-job", ...input }, DEFAULT_SCRIPT_OWNER);
}

/** A stage that pauses the flow for explicit human approval. */
export function humanReview(input: StageInput): StageObject {
  return workUnit({ ...input, requires_human_approval: true }, DEFAULT_REVIEW_OWNER);
}

/** A foreach inner step. */
export function step(input: StepInput): StageObject {
  return workUnit(input);
}

/** A tool_catalog entry an action_dispatch planner may select. */
export function action(input: ActionInput): StageObject {
  return workUnit(input);
}
