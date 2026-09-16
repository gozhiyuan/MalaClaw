import type {
  ActionDispatchStage,
  ForeachStage,
  LoopStage,
  StandardStage,
  WorkflowAction,
  WorkflowCommand,
  WorkflowDef,
  WorkflowStep,
} from "../lib/schema.js";

/** Every input type here is derived from the inferred schema types with
 *  `Partial`, so the canonical Zod schemas in src/lib/schema.ts remain the only
 *  definition of the IR. Adding a field to the schema makes it available to the
 *  SDK automatically; it can never drift into a second parallel definition. */

/** `["node", "scripts/publish.mjs"]` or `{ cmd, args }`. */
export type CommandInput = readonly string[] | { cmd: string; args?: readonly string[] };

/** `3` or `{ max_attempts: 3 }`. */
export type RetryInput = number | { max_attempts: number };

/**
 * An output path, optionally with the contract it must satisfy.
 *
 * The inferred `StandardStage` type has already been through
 * `normalizeOutputs`, so its `outputs` is `string[]` and the authored object
 * form is invisible to builders. Without this override a generated workflow
 * could declare an output but never a schema for it, which is the difference
 * between "the file exists" and "the file is the artifact we promised".
 */
export type OutputInput =
  | string
  | { path: string; schema_ref?: string; allow_unchanged?: boolean };

type WorkUnitOverrides = {
  command?: CommandInput;
  retry?: RetryInput;
  outputs?: readonly OutputInput[];
};

/** Fields shared by standard stages, foreach steps, and catalog actions. */
export type WorkUnitInput =
  Omit<Partial<StandardStage>, keyof WorkUnitOverrides | "type" | "id" | "owner">
  & WorkUnitOverrides
  & { id: string; owner?: string };

export type StageInput = WorkUnitInput;

export type StepInput =
  Omit<Partial<WorkflowStep>, keyof WorkUnitOverrides | "id" | "owner">
  & WorkUnitOverrides
  & { id: string; owner?: string };

export type ActionInput =
  Omit<Partial<WorkflowAction>, keyof WorkUnitOverrides | "id" | "owner">
  & WorkUnitOverrides
  & { id: string; owner?: string };

export type ForeachInput =
  Omit<Partial<ForeachStage>, "type" | "id" | "foreach" | "steps">
  & { id: string; foreach: string; steps: readonly StageObject[] };

export type LoopInput =
  Omit<Partial<LoopStage>, "type" | "id" | "max_rounds" | "stages">
  & { id: string; max_rounds: number; stages: readonly StageObject[] };

export type ActionDispatchInput =
  Omit<Partial<ActionDispatchStage>, "type" | "id" | "owner" | "plan_path">
  & { id: string; plan_path: string; owner?: string };

/** Builders return plain authored objects, not parsed ones: emitting the
 *  authored form keeps generated YAML minimal and readable, while
 *  defineWorkflow() still parses it strictly for validation. */
export type StageObject = Record<string, unknown>;

export type WorkflowInput =
  Omit<Partial<WorkflowDef>, "stages" | "tool_catalog">
  & {
    /** Project id for manifest emission. Deliberately NOT part of the IR:
     *  WorkflowDef is strict and has no `id` field. */
    id?: string;
    name?: string;
    description?: string;
    /** Explicit workflow owners for manifest emission. */
    attachedAgents?: readonly string[];
    stages: readonly StageObject[];
    tool_catalog?: readonly StageObject[];
  };

export type { WorkflowCommand };
