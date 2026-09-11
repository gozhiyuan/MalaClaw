import type { WorkflowDef, WorkflowStage } from "../schema.js";
import { parseStopCondition } from "./stop-condition.js";

export type WorkflowValidationResult = {
  errors: string[];
  warnings: string[];
  /** Units that promise artifacts and declare no effects.
   *
   * A channel of its own rather than a warning, because it is a MIGRATION
   * measure: it is expected to be non-empty for a workflow that has not
   * finished declaring its envelopes, and folding it into the general warnings
   * would drown the ones that mean something is wrong right now. A workflow
   * that sets `require_declared_effects` gets these as errors instead, which is
   * how the migration is finished and kept finished. */
  underspecified: string[];
};

function escapeRegex(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

/** Convert an artifact pattern to a regex. Both `*` globs and `{{item.id}}`
 *  templates match arbitrary path content. */
function patternToRegex(pattern: string): RegExp {
  const wildcarded = pattern.replace(/\{\{[^}]+\}\}/g, "*");
  return new RegExp("^" + wildcarded.split("*").map(escapeRegex).join(".*") + "$");
}

/** True when a produced artifact path satisfies a declared input path.
 *  Either side may contain `*` globs or `{{...}}` templates. */
export function matchesArtifact(produced: string, input: string): boolean {
  if (produced === input) return true;
  return patternToRegex(produced).test(input) || patternToRegex(input).test(produced);
}

type WorkUnit = {
  label: string;
  owner: string;
  inputs: string[];
  outputs: string[];
  modelTier?: string;
  enabled: boolean;
  skippable: boolean;
  disabledReason?: string;
  /** Does it promise artifacts, and does it admit to producing them? A unit
   * that answers yes and no is one the engine runs unisolated while its own
   * manifest says it changes the workspace. */
  producesArtifacts?: boolean;
  declaresEffects?: boolean;
};

/** As the ENGINE decides it, not as a reader would guess: `kind`, `owns` or
 * `writes`. Kept beside the engine's own rule deliberately — two definitions of
 * "has effects" is how a unit ends up isolated by one and not the other. */
function declaredEffects(unit: {
  kind?: string; owns?: string[]; writes?: string[];
}): boolean {
  // `kind` defaults to "plain", which is precisely the value that declares
  // NOTHING — so testing for its presence would mark every unit as declared and
  // this check would never fire.
  return unit.kind === "mutation" || unit.kind === "measurement"
    || (unit.owns?.length ?? 0) > 0 || (unit.writes?.length ?? 0) > 0;
}

function concreteArtifacts(outputs: readonly string[]): boolean {
  return outputs.some((output) => !output.includes("*") && !output.includes("{{"));
}

/** Flatten a stage into ordered work units. Foreach steps keep their declared
 *  order, so within an item pipeline earlier steps' outputs count as produced
 *  for later steps' inputs. */
function validateStopConfig(
  id: string,
  maxRounds: number | undefined,
  stopWhen: string | undefined,
  onExhaustion: "succeed" | "fail" | undefined,
  errors: string[],
  hasStagnation = false,
): void {
  if (onExhaustion === "fail" && !stopWhen) {
    errors.push(`Stage "${id}": on_exhaustion: fail requires stop_when`);
  }
  if (hasStagnation && !stopWhen) {
    errors.push(`Stage "${id}": stop_on_stagnation requires stop_when (the metric it watches)`);
  }
  if (!stopWhen) return;
  if (!maxRounds) {
    errors.push(
      `Stage "${id}": stop_when requires max_rounds (an unbounded loop is not allowed)`,
    );
  }
  if (!parseStopCondition(stopWhen)) {
    errors.push(
      `Stage "${id}": stop_when "${stopWhen}" is not a valid condition (<metric> <op> <number>)`,
    );
  }
}

function validateWhenConfig(id: string, when: string | undefined, errors: string[]): void {
  if (when && !parseStopCondition(when)) {
    errors.push(`Stage "${id}": when "${when}" is not a valid condition (<metric> <op> <number>)`);
  }
}

function toWorkUnits(stage: WorkflowStage, prefix?: string): WorkUnit[] {
  const labelPrefix = prefix ? `${prefix}.` : "";
  if ("stages" in stage) {
    if (!stage.enabled) {
      return stage.stages.flatMap((child) => toWorkUnits({ ...child, enabled: false } as WorkflowStage, `${labelPrefix}${stage.id}`));
    }
    return stage.stages.flatMap((child) => toWorkUnits(child, `${labelPrefix}${stage.id}`));
  }
  if ("steps" in stage) {
    return stage.steps.map((step) => ({
      label: `${labelPrefix}${stage.id}.${step.id}`,
      owner: step.owner,
      inputs: step.inputs,
      outputs: step.outputs,
      modelTier: step.model_tier,
      producesArtifacts: concreteArtifacts(step.outputs),
      declaresEffects: declaredEffects(step),
      enabled: stage.enabled && step.enabled,
      skippable: stage.skippable || step.skippable,
      disabledReason: !stage.enabled ? stage.disabled_reason : step.disabled_reason,
    }));
  }
  if (stage.type === "action_dispatch") {
    return [{
      label: `${labelPrefix}${stage.id}`,
      owner: stage.owner,
      inputs: [stage.plan_path],
      outputs: stage.outputs,
      enabled: stage.enabled,
      skippable: stage.skippable,
      disabledReason: stage.disabled_reason,
    }];
  }
  return [{
    label: `${labelPrefix}${stage.id}`,
    owner: stage.owner,
    inputs: stage.inputs,
    outputs: stage.outputs,
    modelTier: stage.model_tier,
    producesArtifacts: concreteArtifacts(stage.outputs),
    declaresEffects: declaredEffects(stage),
    enabled: stage.enabled,
    skippable: stage.skippable,
    disabledReason: stage.disabled_reason,
  }];
}

function validateToggle(label: string, unit: WorkUnit, errors: string[]): void {
  if (!unit.enabled && !unit.skippable) {
    errors.push(`Stage "${label}": enabled: false requires skippable: true`);
  }
  if (!unit.enabled && !unit.disabledReason) {
    errors.push(`Stage "${label}": enabled: false requires disabled_reason`);
  }
}

/** Semantic checks that need resolved context (schema-shape checks live in Zod).
 *  Errors block install; warnings are informational. */
export function validateWorkflowSemantics(
  workflow: WorkflowDef,
  availableOwnerIds: Set<string>,
): WorkflowValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const underspecified: string[] = [];
  // Seed with user/environment-provided artifacts so they never trigger warnings.
  const producedOutputs: string[] = [...workflow.external_inputs];
  const disabledOutputs: string[] = [];

  for (const stage of workflow.stages) {
    validateWhenConfig(stage.id, "when" in stage ? stage.when : undefined, errors);
    if (!("steps" in stage) && stage.type !== "action_dispatch") {
      validateStopConfig(stage.id, stage.max_rounds, stage.stop_when, stage.on_exhaustion, errors, "stop_on_stagnation" in stage && stage.stop_on_stagnation !== undefined);
      if ("stages" in stage) {
        for (const child of stage.stages) {
          validateWhenConfig(`${stage.id}.${child.id}`, "when" in child ? child.when : undefined, errors);
          if (!("steps" in child) && child.type !== "action_dispatch") {
            validateStopConfig(`${stage.id}.${child.id}`, child.max_rounds, child.stop_when, child.on_exhaustion, errors);
          }
        }
      }
    }
    for (const unit of toWorkUnits(stage)) {
      validateToggle(unit.label, unit, errors);
      if (!availableOwnerIds.has(unit.owner)) {
        errors.push(
          `Stage "${unit.label}": owner "${unit.owner}" is not an agent in any selected team or attached agent`,
        );
      }
      // A unit that promises artifacts and declares no effects is saying two
      // contradictory things, and the engine believes the quieter one: with no
      // `kind`, `owns` or `writes` it runs straight in the canonical workspace,
      // with no isolated copy, no diff validation, and no way to notice a write
      // it never declared. Reported always, so the gap is countable; fatal only
      // when the workflow has declared it has finished migrating.
      if (unit.producesArtifacts && !unit.declaresEffects) {
        const message =
          `Stage "${unit.label}": declares outputs but no kind/owns/writes, so it runs ` +
          `unisolated and its undeclared writes cannot be detected`;
        underspecified.push(message);
        if (workflow.require_declared_effects) errors.push(message);
      }
      if (unit.modelTier && !(workflow.model_tiers && unit.modelTier in workflow.model_tiers)) {
        errors.push(
          `Stage "${unit.label}": model_tier "${unit.modelTier}" is not defined in workflow.model_tiers`,
        );
      }
      if (!unit.enabled) {
        disabledOutputs.push(...unit.outputs);
        continue;
      }
      for (const input of unit.inputs) {
        if (!producedOutputs.some((out) => matchesArtifact(out, input))) {
          if (disabledOutputs.some((out) => matchesArtifact(out, input))) {
            errors.push(
              `Stage "${unit.label}": required input "${input}" is produced only by an earlier disabled stage; make it optional or declare it in external_inputs`,
            );
          } else {
            warnings.push(
              `Stage "${unit.label}": input "${input}" is not produced by any earlier stage (fine if it is user-provided)`,
            );
          }
        }
      }
      producedOutputs.push(...unit.outputs);
    }
  }

  return { errors, warnings, underspecified };
}

export const SUPPORTED_IR_VERSION = 2;

export class IrVersionError extends Error {
  constructor(readonly found: unknown) {
    super(
      `ir_version ${found === undefined ? 1 : JSON.stringify(found)} is no longer supported; ` +
      `this engine executes ir_version ${SUPPORTED_IR_VERSION}. Recompile the workflow with a ` +
      `current compiler and reinitialize with \`malaclaw flow reset\`. Artifacts are preserved; ` +
      `only flow state is reinitialized.`,
    );
    this.name = "IrVersionError";
  }
}

/** Runs on the RAW manifest, before Zod. An unversioned document is v1 and must
 * produce this message rather than a generic "expected literal 2" issue —
 * an operator reading "invalid literal" learns nothing about what to do. */
export function assertSupportedIrVersion(raw: unknown): void {
  const found = (raw as { ir_version?: unknown } | null)?.ir_version;
  if (found !== SUPPORTED_IR_VERSION) throw new IrVersionError(found);
}
