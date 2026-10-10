import { z } from "zod";
import { isSafeWorkspacePath, SAFE_ID_PATTERN } from "./workflow/safe-paths.js";

// Workflow ids become unit keys and filenames (prompts, blockers, checkpoints);
// artifact paths are joined with the workspace dir. Both must be path-safe.
const workflowId = z.string().regex(
  SAFE_ID_PATTERN,
  "must start alphanumeric and contain only letters, digits, _ or - (ids become filenames)",
);
const workspacePath = z.string().refine(
  isSafeWorkspacePath,
  "must be a relative path inside the workspace (no absolute paths or .. segments)",
);

// ── Workflow definition (malaclaw.yaml workflow:) ───────────────────────────
// The parsed, default-applied WorkflowDef is the framework-neutral workflow IR.
// Execution semantics (engine, WorkerRuntime) arrive in a later milestone.
//
// These schemas are .strict() — unlike the rest of this file — because workflow
// YAML is user-edited and a silently-stripped typo (requiresHumanApproval,
// maxAttempts) could drop an approval gate. Fail closed on unknown keys.

export const WorkflowRetry = z
  .object({
    max_attempts: z.number().int().min(1).max(10).default(2),
  })
  .strict();

// Classified worker outcomes so the scheduler can act deterministically
// instead of treating every failure as a generic error.
export const StageRunOutcome = z.enum([
  "success",
  /** A remote job has been submitted or is still running. The engine stores
   * its opaque handle and the supervisor re-enters the same stage to poll it. */
  "remote_pending",
  /** The operator explicitly interrupted an in-flight worker. The engine
   * preserves its checkpoint and leaves the unit pending for an explicit
   * resume; it is never treated as a worker or provider failure. */
  "cancelled",
  "validation_failed",
  "worker_error",
  "timeout",
  "rate_limited",
  "quota_exhausted",
  "permission_blocked",
  "tool_missing",
  "model_unavailable",
  "budget_exceeded",
]);

// A named model tier maps cheap/balanced/strong work to a runtime + model.
export const ModelTier = z
  .object({
    runtime: z.string().min(1),
    model: z.string().optional(),
    max_cost_usd: z.number().positive().optional(),
    requires_budget_approval: z.boolean().default(false),
  })
  .strict();

/** A quota fallback can name only a runtime (using that runtime's default
 * model), or pin the fallback provider's model explicitly. Keeping the model
 * with the fallback prevents a Claude model id from being passed to Codex. */
export const RuntimeFallbackCandidate = z.union([
  z.string().min(1),
  z.object({
    runtime: z.string().min(1),
    model: z.string().min(1).optional(),
  }).strict(),
]);

// Explicit runtime selection + failure policy. Fallback is never silent:
// the engine records requested vs actual runtime/model in state and events.
export const RuntimePolicy = z
  .object({
    primary: z.string().min(1).default("dry-run"),
    // Optional defaults for the primary runtime. A unit or model tier can
    // still select a different model; these exist so a workflow can be fully
    // reproducible without depending on a developer's local CLI config.
    model: z.string().min(1).optional(),
    model_reasoning_effort: z.string().min(1).optional(),
    fallback: z.array(RuntimeFallbackCandidate).default([]),
    on_rate_limit: z.enum(["backoff", "fail"]).default("backoff"),
    on_quota_exhausted: z.enum(["try_fallback", "pause"]).default("pause"),
    on_budget_exceeded: z.enum(["require_approval", "pause"]).default("require_approval"),
  })
  .strict();

export const WorkflowCommand = z
  .object({
    cmd: z.string().min(1),
    args: z.array(z.string()).default([]),
  })
  .strict();

/** An output is either a bare path or a path with a contract attached:
 *
 * ```yaml
 * outputs:
 *   - draft.md
 *   - path: reports/scorecard.json
 *     schema_ref: schemas/scorecard.schema.json
 * ```
 *
 * The object form is normalized away at parse time (see normalizeOutputs), so
 * every existing consumer keeps seeing `outputs: string[]`. Only the extra
 * contract information is lifted into a separate, optional field. */
export const WorkflowOutput = z.union([
  workspacePath,
  z
    .object({
      path: workspacePath,
      /** Workspace-relative JSON Schema this artifact must satisfy. */
      schema_ref: workspacePath.optional(),
      /** Equivalent to listing this path in allow_unchanged_outputs. */
      allow_unchanged: z.boolean().optional(),
    })
    .strict(),
]);

/**
 * What a human reviewer is actually being asked.
 *
 * Without this, an approval gate is a bare boolean: the operator sees "stage X
 * needs approval" and has to reconstruct the question from the artifacts. The
 * request is additive and optional, so every existing approval keeps working
 * exactly as before.
 */
export const HumanReviewRequest = z
  .object({
    question: z.string().min(1),
    /** Constrain the answer to a fixed set. Rejected if the response differs. */
    choices: z.array(z.string().min(1)).min(1).optional(),
    /** JSON Schema the structured part of the response must satisfy. */
    response_schema_ref: workspacePath.optional(),
    /** Artifacts the reviewer should look at, beyond the stage's outputs. */
    related_artifacts: z.array(workspacePath).default([]),
  })
  .strict();
export type HumanReviewRequest = z.infer<typeof HumanReviewRequest>;

/** Contract attached to one declared output path. */
export const OutputContract = z
  .object({
    schema_ref: workspacePath.optional(),
  })
  .strict();

type RawOutput = z.infer<typeof WorkflowOutput>;

/**
 * Flatten `outputs` into plain paths, lifting contracts into `output_contracts`
 * and folding `allow_unchanged` into the existing `allow_unchanged_outputs`.
 *
 * `output_contracts` is omitted entirely when no output declared one, so a
 * manifest that never uses the object form parses to a byte-identical IR. That
 * keeps this change additive under the docs/workflow-ir.md policy: no
 * ir_version bump, and no perturbed workflow hashes for existing runs.
 */
function normalizeOutputs<T extends {
  outputs: RawOutput[];
  allow_unchanged_outputs: string[];
  output_contracts?: Record<string, z.infer<typeof OutputContract>>;
}>(
  unit: T,
): Omit<T, "outputs"> & {
  outputs: string[];
  output_contracts?: Record<string, z.infer<typeof OutputContract>>;
} {
  const paths: string[] = [];
  // Seed with any contracts already present so parsing is idempotent: this
  // transform adds `output_contracts`, and the schema is strict, so re-parsing
  // its own result must round-trip rather than throw. `malaclaw validate`
  // loads then resolves, which parses twice.
  const contracts: Record<string, z.infer<typeof OutputContract>> = { ...(unit.output_contracts ?? {}) };
  const allowUnchanged = [...unit.allow_unchanged_outputs];

  for (const output of unit.outputs) {
    if (typeof output === "string") {
      paths.push(output);
      continue;
    }
    paths.push(output.path);
    if (output.schema_ref !== undefined) contracts[output.path] = { schema_ref: output.schema_ref };
    if (output.allow_unchanged === true && !allowUnchanged.includes(output.path)) {
      allowUnchanged.push(output.path);
    }
  }

  const normalized = { ...unit, outputs: paths, allow_unchanged_outputs: allowUnchanged };
  if (Object.keys(contracts).length === 0) return normalized;
  return { ...normalized, output_contracts: contracts };
}

/**
 * Make parsing idempotent without leaking a derived field into the authoring
 * contract.
 *
 * `normalizeOutputs` *adds* `output_contracts`, and the unit schemas are
 * `.strict()`, so re-parsing an already-parsed manifest threw — which is what
 * `malaclaw validate` does when it loads and then resolves. Every workflow
 * using a `schema_ref` output failed validation as a result.
 *
 * Folding the map back into the authored object form (rather than declaring
 * `output_contracts` as an input field) keeps `schemas/*.json` describing the
 * shape authors actually write, which `tests/manifest-schema-export.test.ts`
 * enforces as the cross-language SDK contract.
 */
function acceptNormalizedOutputs(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const unit = value as Record<string, unknown>;
  const contracts = unit.output_contracts;
  if (!contracts || typeof contracts !== "object" || Array.isArray(contracts)) return value;
  const byPath = contracts as Record<string, { schema_ref?: unknown }>;
  const outputs = Array.isArray(unit.outputs) ? unit.outputs : [];
  const { output_contracts: _dropped, ...rest } = unit;
  return {
    ...rest,
    outputs: outputs.map((output) => {
      if (typeof output !== "string") return output;
      const schemaRef = byPath[output]?.schema_ref;
      return typeof schemaRef === "string" ? { path: output, schema_ref: schemaRef } : output;
    }),
  };
}

// Fields shared by normal stages and foreach inner steps.
/** A criterion compiled by the domain layer, carrying tolerance and direction
 * so the kernel needs no metric registry.
 *
 * Two kinds, discriminated on `kind`. Not every objective is a number: a defect
 * can be real, repairable and have no registered metric. The domain layer emits
 * a verification criterion for those, satisfied when a named check re-runs
 * clean. The kernel stays domain-neutral — `verification_id` is an opaque
 * string it hands back, and it knows nothing about what the check means. */
/** The metric arm's shape.
 *
 * Unrefined, because `z.discriminatedUnion` needs plain objects: it reads the
 * discriminant to pick an arm, which a `ZodEffects` wrapper would hide. The
 * direction rule below is applied to the union and to the standalone type from
 * one function, so the two cannot drift. */
const MetricCriterionShape = z
  .object({
    /** Explicit, never defaulted. `z.discriminatedUnion` reads the discriminant
     * BEFORE applying any member's defaults, so an object omitting `kind`
     * matches no arm and is rejected outright. */
    kind: z.literal("metric"),
    metric: z.string().min(1),
    /** Canonical scope; the empty string means workspace-global. */
    scope_key: z.string().default(""),
    operator: z.enum(["at_least", "at_most", "equals"]),
    target: z.number().finite(),
    tolerance: z.number().nonnegative(),
    direction: z.enum(["maximize", "minimize"]),
  })
  .strict();

/** An operator that fights its metric's direction is a compiler bug, not an
 * unusual objective: `at_most` on a maximize metric caps something the run is
 * supposed to raise. */
function checkDirection(
  criterion: { kind: string; operator?: string; direction?: string }, ctx: z.RefinementCtx,
): void {
  if (criterion.kind !== "metric") return;
  if (criterion.direction === "maximize" && criterion.operator === "at_most") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["operator"],
      message: "at_most fights a maximize direction; the compiler must not emit it" });
  }
  if (criterion.direction === "minimize" && criterion.operator === "at_least") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["operator"],
      message: "at_least fights a minimize direction; the compiler must not emit it" });
  }
}

export const MetricCriterion = MetricCriterionShape.superRefine(checkDirection);
export type MetricCriterion = z.infer<typeof MetricCriterion>;

/** Satisfied when a named verification re-runs clean AFTER the attempt's
 * effects are applied.
 *
 * It carries no digest. A criterion is compiled before the repair runs, and the
 * bytes it must be verified against do not exist yet; a digest fixed here could
 * only ever name the pre-repair state. Freshness is bound at request time
 * instead — the kernel issues a verification request once effects are applied,
 * and only a result carrying that request's id can satisfy this. */
export const VerificationCriterion = z
  .object({
    kind: z.literal("verification"),
    verification_id: z.string().min(1),
    scope_key: z.string().default(""),
    expect_pass: z.boolean().default(true),
  })
  .strict();
export type VerificationCriterion = z.infer<typeof VerificationCriterion>;

export const Criterion = z
  .discriminatedUnion("kind", [MetricCriterionShape, VerificationCriterion])
  .superRefine(checkDirection);
export type Criterion = z.infer<typeof Criterion>;

/** Narrows to the numeric half. Gap closure, progress and tolerance apply only
 * to metric criteria; asking how much of a pass/fail check closed is
 * meaningless. */
export function isMetricCriterion(criterion: Criterion): criterion is MetricCriterion {
  return criterion.kind === "metric";
}

export const MustImprove = z
  .object({
    metric: z.string().min(1),
    scope_key: z.string().default(""),
    /** Progress that counts as real movement rather than measurement noise. */
    min_absolute_delta: z.number().nonnegative().default(0),
    /** Fraction of the remaining gap that must close for an attempt to count. */
    min_gap_fraction: z.number().min(0).max(1).default(0),
    max_attempts: z.number().int().min(1).max(20).default(3),
  })
  .strict();
export type MustImprove = z.infer<typeof MustImprove>;

/**
 * A single `*` inside the FINAL path segment: `dir/*.md`,
 * `evidence/section-*.json`, `dir/*`.
 *
 * Strictly narrower than the `dir/*` form already supported, because the
 * literal text around the wildcard must also match, and the wildcard can
 * never cross a `/`. Anything else containing a `*` matches nothing, which
 * is why `findUnsupportedEnvelopePatterns` refuses it rather than letting it
 * look like a declaration.
 */
const SEGMENT_GLOB = /^(?<dir>.*\/)(?<before>[^/*]*)\*(?<after>[^/*]*)$/;

/** Matches a declared effect envelope. Deliberately not a general glob: only an
 * exact path, a trailing `/**` prefix, a directory, or a single-segment `*`
 * (optionally with an extension), so an envelope cannot be widened by a
 * pattern nobody reads carefully. */
export function matchesEnvelope(pattern: string, filePath: string): boolean {
  if (pattern.endsWith("/**")) return filePath.startsWith(pattern.slice(0, -2));
  // A pattern ending in a bare slash names a DIRECTORY, and no file is ever
  // called `chapters/`. Matching it literally meant such a read copied nothing
  // into the task workspace, and every evaluator reading that directory
  // reported its metric unavailable from an empty copy — a workspace defect
  // that looked exactly like an unmeasurable objective.
  if (pattern.endsWith("/")) return filePath.startsWith(pattern);
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return filePath.startsWith(prefix) && !filePath.slice(prefix.length).includes("/");
  }
  // `fulltext/*.md`, `evidence/section-*.json` — the same single-segment
  // match as `dir/*`, further narrowed by the literal text around the
  // wildcard. These had no case here, so they fell through to the exact
  // comparison below and matched nothing: the declaring stage got an empty
  // directory in its task workspace and its validator reported the artifact
  // missing. Strictly narrower than a form already supported, so recognizing
  // them cannot widen any envelope.
  const segmentGlob = SEGMENT_GLOB.exec(pattern);
  if (segmentGlob?.groups) {
    const { dir, before, after } = segmentGlob.groups;
    if (!filePath.startsWith(dir!)) return false;
    const name = filePath.slice(dir!.length);
    return !name.includes("/")
      && name.startsWith(before!)
      && name.endsWith(after!)
      // The wildcard must stand for at least one character, so `fulltext/.md`
      // is not a match for `fulltext/*.md`.
      && name.length > before!.length + after!.length;
  }
  return pattern === filePath;
}

/**
 * Envelope patterns that contain a wildcard this matcher does not understand.
 *
 * Such a pattern matches nothing and says so to nobody: it reads like a
 * declaration, passes every shape check, and leaves the stage with an empty
 * task workspace. `fulltext/*.md` did exactly that on seven stages and
 * `chapters/*.md` on sixteen. A declaration that cannot match is an authoring
 * error, so it is refused rather than silently honoured as an exact path.
 *
 * Foreach templates (`{{item.id}}`) are resolved before matching and are not
 * inspected here.
 */
export function findUnsupportedEnvelopePatterns(patterns: readonly string[]): string[] {
  return patterns.filter((pattern) => {
    if (!pattern.includes("*") || pattern.includes("{{")) return false;
    // A supported form still has to have its wildcard at the END. A second
    // one earlier in the path (`build/submission/*/manifest.json`) is the
    // mid-path case the matcher cannot express.
    if (pattern.endsWith("/**")) return pattern.slice(0, -3).includes("*");
    const segmentGlob = SEGMENT_GLOB.exec(pattern);
    if (segmentGlob?.groups) return segmentGlob.groups.dir!.includes("*");
    return true;
  });
}

const workUnitFields = {
  id: workflowId,
  title: z.string().optional(),
  /** Product-level lifecycle phase. This is descriptive control-plane
   * metadata: it groups durable units without prescribing how a worker
   * performs the intellectual task. */
  phase: z.string().regex(/^[a-z][a-z0-9_-]*$/).optional(),
  owner: z.string().min(1),
  inputs: z.array(workspacePath).default([]),
  // Used if present, never required: exempt from the engine's input-existence
  // check (future milestone) and from input-provenance warnings.
  optional_inputs: z.array(workspacePath).default([]),
  // Binary visual artifacts attached to a multimodal worker as prompt images.
  // Unlike `skills`, these are never decoded and injected into the text prompt.
  image_inputs: z.array(workspacePath).default([]),
  outputs: z.array(WorkflowOutput).default([]),
  /** Explicit pass-through outputs that are allowed to remain byte-for-byte
   * unchanged when a stage has no new information. Every other concrete
   * output must be refreshed by the current attempt. */
  allow_unchanged_outputs: z.array(workspacePath).default([]),
  // Advisory tool names mentioned in the stage prompt (any runtime).
  tools: z.array(z.string()).default([]),
  // Harness tool grants: maps to claude-code --allowedTools. Requires a
  // runtime with the cli_harness_tools capability.
  allowed_tools: z.array(z.string().min(1)).default([]),
  // Workspace-relative skill documents injected into the stage prompt.
  skills: z.array(workspacePath).default([]),
  // Non-negotiable, stage-local instructions. Keep these structured instead
  // of smuggling contracts into owner personas shared by unrelated stages.
  instructions: z.array(z.string().min(1)).default([]),
  validators: z.array(z.string()).default([]),
  validator_commands: z.array(WorkflowCommand).default([]),
  requires_human_approval: z.boolean().default(false),
  /** Optional structured question attached to this unit's approval gate.
   * Only meaningful alongside requires_human_approval / requires_operator_response. */
  review: HumanReviewRequest.optional(),
  /** Disabled units are retained in the graph/state as `skipped`; they never
   * silently disappear. Only explicit opt-in units may be disabled. */
  skippable: z.boolean().default(false),
  enabled: z.boolean().default(true),
  disabled_reason: z.string().min(1).optional(),
  /** Execute this unit only when the numeric workspace metric satisfies the
   * expression.  This makes optional recovery work explicit and auditable
   * without allowing an LLM to alter the workflow graph. */
  when: z.string().optional(),
  retry: WorkflowRetry.optional(),
  // Runtime/model selection overrides. Resolution order:
  // unit override -> model_tier -> workflow runtime_policy.primary.
  runtime: z.string().optional(),
  model: z.string().optional(),
  // Codex consumes this as `-c model_reasoning_effort=...`. Other runtimes
  // receive the field but may ignore it until they support an equivalent.
  model_reasoning_effort: z.string().min(1).optional(),
  model_tier: z.string().optional(),
  command: WorkflowCommand.optional(),
  /** What this unit does to the workspace.
   *
   * `mutation` changes artifacts; `measurement` observes them; `plain` is
   * everything else. The separation exists so a unit can never both change a
   * thing and grade its own change. */
  kind: z.enum(["plain", "mutation", "measurement"]).default("plain"),
  /** Paths this unit may read. Advisory today, enforced when the task
   * workspace lands. */
  reads: z.array(workspacePath).default([]),
  /** Paths this unit is expected to CHANGE. Distinct from `outputs`, which
   * names artifacts that must exist and validate. */
  writes: z.array(workspacePath).default([]),
  /** The envelope every write and output must fall inside. */
  owns: z.array(z.string().min(1)).default([]),
  /** Metrics this unit records observations for. Only a measurement unit may
   * declare any. */
  writes_observations: z.array(z.string().min(1)).default([]),
  /** Measurement units that must run before this unit's contract is judged. */
  evaluate_with: z.array(workflowId).default([]),
  /** Rebuild and rerun direct producers before this measurement.  Used for
   * reductions of model judgments: a post-repair acquisition must reduce a
   * newly produced review, never a pre-repair artifact. */
  refresh_producers: z.boolean().optional(),
  /** Exact raw artifacts whose producers must be refreshed before this
   * measurement. Kept narrow so an acquisition does not revive unrelated
   * optional inputs such as an adjudication record. */
  refresh_producer_outputs: z.array(workspacePath).optional(),
  acceptance: z.array(Criterion).default([]),
  /** Metric objectives only: preservation is measured as a value that must not
   * regress, and a verification either passes or does not. */
  must_preserve: z.array(MetricCriterion).default([]),
  must_improve: z.array(MustImprove).default([]),
  /** The capability authorized to correct a block this unit raises.
   *
   * Declared by the domain layer, because the kernel does not know what can
   * undo this unit's work; inventing a name would produce a block nobody is
   * permitted to clear. */
  corrective_capability: z.string().min(1).optional(),
  /** Stage to run when this unit's contract outcome maps to `diagnose`.
   * Validated against declared stage ids. */
  on_diagnose: workflowId.optional(),
  /** Declared by a DIAGNOSING stage: where it writes the decision the kernel
   * will act on.
   *
   * Its presence is the promise. A hook stage that declares this path must
   * leave a parseable `DiagnosisResult` there, and an unreadable or invalid one
   * becomes an operator block rather than a resume — because the alternative is
   * carrying on with no idea whether the next attempt differs from the one that
   * just failed. A hook that declares nothing here is an advisory corrective
   * stage: it runs, it discharges the gate by succeeding, and it steers
   * nothing. Making the promise explicit is what keeps "diagnosis chose a
   * different strategy" from being indistinguishable from "diagnosis wrote a
   * report nobody read". */
  diagnosis_output: workspacePath.optional(),
};

/** Rejects effect declarations that contradict the unit's own kind.
 *
 * A mutation unit writing its own observations is the specific failure this
 * prevents: a repair that grades itself will report success whatever it did. */
function checkEffects(unit: {
  id: string; kind: string; writes: string[]; owns: string[];
  reads?: string[];
  writes_observations: string[];
  must_preserve: unknown[];
  corrective_capability?: string;
  /** Accepts either output form: this runs before normalizeOutputs. */
  outputs: ReadonlyArray<string | { path: string }>;
}, ctx: z.RefinementCtx): void {
  // An envelope pattern the matcher cannot express matches NOTHING, and says
  // so to nobody: the stage gets an empty task workspace and its validator
  // reports the artifact missing. Refused here so an unmatchable declaration
  // is an authoring error rather than a run-time mystery.
  for (const [field, patterns] of [
    ["reads", unit.reads ?? []], ["writes", unit.writes], ["owns", unit.owns],
  ] as const) {
    const unsupported = findUnsupportedEnvelopePatterns(patterns);
    if (unsupported.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field],
        message: `${unit.id} declares ${field} pattern(s) that can never match: ${unsupported.join(", ")}. `
          + "Supported forms are an exact path, `dir/`, `dir/*`, `dir/*.ext`, or `dir/**`." });
    }
  }
  if (unit.kind === "mutation" && unit.writes_observations.length > 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["writes_observations"],
      message: `a mutation unit may not write observations; ${unit.id} would grade its own change` });
  }
  if (unit.kind === "measurement" && (unit.writes.length > 0 || unit.owns.length > 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["writes"],
      message: `a measurement unit may not declare writes or an owns envelope; ${unit.id} would change what it observes` });
  }
  // A unit that protects an invariant can break it, and a broken invariant
  // blocks the workspace. Someone has to be authorized to put it back, and the
  // kernel must not invent that name: a made-up capability produces a block
  // nobody is permitted to clear. Refused here rather than mid-run.
  if (unit.must_preserve.length > 0 && !unit.corrective_capability) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["corrective_capability"],
      message: `${unit.id} declares must_preserve but no corrective_capability; ` +
        `a block it raises could never be corrected` });
  }
  if (unit.owns.length === 0) return;
  const outputs = unit.outputs.map((output) => typeof output === "string" ? output : output.path);
  for (const target of [...unit.writes, ...outputs]) {
    if (!unit.owns.some((pattern) => matchesEnvelope(pattern, target))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["writes"],
        message: `${unit.id} touches ${target}, outside its owns envelope` });
    }
  }
}

// Inner step of a foreach item pipeline. Output paths may use {{item.id}}
// templates — opaque strings here, resolved by the engine.
export const WorkflowStep = z.preprocess(acceptNormalizedOutputs,
  z.object(workUnitFields).strict().superRefine(checkEffects).transform(normalizeOutputs));

/** A catalog entry is an executable capability, not an arbitrary command the
 * model can invent. The dispatcher only materializes entries declared here. */
export const WorkflowAction = z.preprocess(acceptNormalizedOutputs, z
  .object({
    ...workUnitFields,
    /** Prevent one action-plan from repeatedly spending on the same tool. */
    max_invocations: z.number().int().min(1).max(10).default(1),
    /** Run the action to materialize an operator brief, then pause before any
     * later action starts. The approval is attached to this action unit. */
    requires_operator_response: z.boolean().default(false),
  })
  .strict()
  .superRefine(checkEffects)
  .transform(normalizeOutputs));

export const StandardStage = z.preprocess(acceptNormalizedOutputs, z
  .object({
    ...workUnitFields,
    type: z.literal("stage").optional(),
    max_rounds: z.number().int().min(1).optional(),
    stop_when: z.string().optional(),
    /** What a bounded improvement loop means when its quality target is
     * still unmet. "succeed" preserves the historical best-effort behavior;
     * "fail" makes the unmet condition a release gate. */
    on_exhaustion: z.enum(["succeed", "fail"]).default("succeed"),
  })
  .strict()
  .superRefine(checkEffects)
  .transform(normalizeOutputs));

export const ForeachStage = z
  .object({
    type: z.literal("foreach"),
    id: workflowId,
    title: z.string().optional(),
    phase: z.string().regex(/^[a-z][a-z0-9_-]*$/).optional(),
    foreach: z.string().min(1), // path into an artifact, e.g. "outline.sections"
    /** Evaluated before expansion, so a skipped fanout needs no item artifact. */
    when: z.string().optional(),
    item_name: z.string().default("item"),
    max_parallel: z.number().int().min(1).default(1),
    skippable: z.boolean().default(false),
    enabled: z.boolean().default(true),
    disabled_reason: z.string().min(1).optional(),
    steps: z.array(WorkflowStep).min(1),
  })
  .strict()
  .superRefine((stage, ctx) => {
    const seen = new Set<string>();
    stage.steps.forEach((step, i) => {
      if (seen.has(step.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["steps", i, "id"],
          message: `Duplicate step id "${step.id}"`,
        });
      }
      seen.add(step.id);
    });
  });

/** A declarative bridge from an LLM-produced action plan to allowlisted work
 * units. The engine validates the plan, records why each tool was selected,
 * and executes only `workflow.tool_catalog` entries. */
export const ActionDispatchStage = z
  .object({
    type: z.literal("action_dispatch"),
    id: workflowId,
    title: z.string().optional(),
    phase: z.string().regex(/^[a-z][a-z0-9_-]*$/).optional(),
    owner: z.string().min(1),
    plan_path: workspacePath,
    outputs: z.array(workspacePath).default(["reports/action-dispatch.json"]),
    /** Hard upper bound across selected actions in one dispatch. */
    max_actions: z.number().int().min(1).max(20).default(6),
    /** Optional narrower allowlist than the workflow catalog. */
    allowed_actions: z.array(workflowId).default([]),
    /** Turns one validated finding set into a concrete action instance.
     *
     * The kernel appends `--request <abs> --output <abs>` to the declared args
     * and runs it, then parses the output file. A command with no defined
     * transport can be described but never executed. */
    materializer: WorkflowCommand.optional(),
    /** Artifacts carrying pre-dispatch verdicts the kernel reads BEFORE
     * selecting actions, so an objective proven unattainable never consumes a
     * round. */
    verdict_inputs: z.array(workspacePath).default([]),
    /** Optional command returning a CostEstimate for the round about to be
     * dispatched, compared against run_limits before anything is spent. */
    cost_probe: WorkflowCommand.optional(),
    /** Stage to run when a contract outcome maps to `diagnose`. Validated
     * against the declared stage ids. */
    on_diagnose: workflowId.optional(),
    /** Let a dispatch record an exhausted external timeout/rate-limit action
     * and continue with independent actions. The failed child remains durable
     * state for explicit operator retry; validation and plan errors still
     * fail closed. */
    continue_on_recoverable_failure: z.boolean().optional(),
    skippable: z.boolean().default(false),
    enabled: z.boolean().default(true),
    disabled_reason: z.string().min(1).optional(),
    when: z.string().optional(),
  })
  .strict();

/** Stop a bounded loop early when the stop_when metric plateaus. Rewriting an
 *  artifact that has stopped improving just burns quota — AutoResearch V2 uses
 *  the same "Δ small for N rounds" rule. Requires stop_when (the metric it
 *  watches). on_stagnation controls whether a plateau is a soft stop or a
 *  release failure, defaulting to the loop's on_exhaustion policy. */
export const StopOnStagnation = z
  .object({
    min_delta: z.number().positive(),
    consecutive_rounds: z.number().int().min(1).default(2),
    on_stagnation: z.enum(["succeed", "fail"]).optional(),
  })
  .strict();

export const LoopStage = z
  .object({
    type: z.literal("loop"),
    id: workflowId,
    title: z.string().optional(),
    phase: z.string().regex(/^[a-z][a-z0-9_-]*$/).optional(),
    max_rounds: z.number().int().min(1),
    stop_when: z.string().optional(),
    stop_on_stagnation: StopOnStagnation.optional(),
    /** See StandardStage.on_exhaustion. */
    on_exhaustion: z.enum(["succeed", "fail"]).default("succeed"),
    skippable: z.boolean().default(false),
    enabled: z.boolean().default(true),
    disabled_reason: z.string().min(1).optional(),
    stages: z.array(z.union([ForeachStage, ActionDispatchStage, StandardStage])).min(1),
  })
  .strict()
  .superRefine((stage, ctx) => {
    const seen = new Set<string>();
    stage.stages.forEach((child, i) => {
      if (seen.has(child.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["stages", i, "id"],
          message: `Duplicate loop child stage id "${child.id}"`,
        });
      }
      seen.add(child.id);
    });
  });

// Not a discriminatedUnion: normal stages may omit `type`, and Zod v3
// discriminated unions require the discriminator on every member. ForeachStage
// is listed first but order does not affect correctness — strictness makes the
// two shapes mutually exclusive.
export const WorkflowStage = z.union([LoopStage, ForeachStage, ActionDispatchStage, StandardStage]);

/** Run guardrails: what THIS workflow may consume before pausing. These are
 *  not provider quotas (MalaClaw cannot observe subscription quota) and not
 *  exact caps — token totals are recorded after each unit finishes, so a cap
 *  can overshoot by one in-flight unit. The per-unit time cap bounds that. */
export const RunLimits = z
  .object({
    /** Pause before starting the next unit once recorded tokens reach this. */
    max_recorded_tokens: z.number().int().positive().optional(),
    /** Hard per-unit timeout (replaces the built-in 10-minute default). */
    max_unit_minutes: z.number().positive().optional(),
    /** Total active worker time across the run (excludes approval waits). */
    max_active_run_minutes: z.number().positive().optional(),
    /** Ceilings in the SAME units a cost probe reports. A budget in dollars
     * and a token total cannot bound a projection expressed in model calls and
     * renders, so comparing them would be arithmetic on unrelated quantities.
     * Absent is unbounded, never zero. */
    max_model_calls: z.number().int().nonnegative().optional(),
    max_renders: z.number().int().nonnegative().optional(),
    /** Only pause is implemented; the field exists so intent is explicit. */
    on_limit: z.literal("pause").default("pause"),
  })
  .strict();

export const WorkflowPhase = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]*$/),
  title: z.string().min(1),
  description: z.string().min(1).optional(),
}).strict();

export const WorkflowDef = z
  .object({
    /** Which generation of the execution IR this manifest targets.
     *
     * Required and literal 2. It previously defaulted to 1, which meant an
     * unversioned manifest was silently read as v1; under v2 that silence would
     * let a manifest with no effect declarations run as though it had declared
     * none deliberately. Task 3 turns an explicit v1 into a migration error.
     * Deliberately excluded from workflowHash() — see docs/workflow-ir.md.
     * A change here is a reset-class change, enforced explicitly by the engine
     * rather than by hash drift. */
    ir_version: z.literal(2),
    mode: z.string().optional(),
    artifact_type: z.string().optional(),
    /** Ordered, product-defined lifecycle vocabulary for generic observers.
     * MalaClaw does not assign semantic meaning to these labels. */
    phase_catalog: z.array(WorkflowPhase).optional(),
    // Artifacts supplied by the user or environment (expected to exist)
    // rather than produced by a stage — exempt from provenance warnings.
    external_inputs: z.array(workspacePath).default([]),
    /** Where the engine keeps observations and verification results. Declared
     * rather than hardcoded so a workspace can relocate it. */
    observation_store: z.string().min(1).default(".malaclaw/observations"),
    /** Verification ids the domain layer can actually run.
     *
     * Declared by the workflow, not inferred from the criteria that reference
     * them: deriving the set from its own consumers makes every requested
     * verifier automatically known, so an unregistered one is undetectable and
     * its criterion could never be satisfied. */
    verifiers: z.array(z.string().min(1)).default([]),
    /** The command that ANSWERS verification requests.
     *
     * The kernel issues a request after an attempt's effects are applied, but
     * it never verifies anything itself — it does not know what any of these
     * ids mean. This command does. The kernel appends
     * `--request <abs> --output <abs>` exactly as it does for a materializer,
     * and ingests the returned envelope. Without it, every verification
     * criterion stays pending forever and the units carrying them report
     * `measurement_failed` on a repair that may well have worked. */
    verifier_command: WorkflowCommand.optional(),
    /** The command told how each dispatched attempt was JUDGED.
     *
     * The kernel appends `--record <abs>` and runs it once per judged attempt.
     * The domain layer owns the attempt ledger a diagnosis reads — it is the
     * only side that knows what a strategy fingerprint meant — but only the
     * kernel knows the outcome. Without this channel every attempt stays
     * recorded as `dispatched`, and the diagnosing unit is asked to pick a
     * different strategy from a history in which nothing has failed yet. */
    outcome_command: WorkflowCommand.optional(),
    /** Refuse to run a unit that produces artifacts without declaring that it
     * does.
     *
     * A unit with no `kind`, no `owns` and no `writes` has, as far as the
     * kernel is concerned, no effects: it runs directly in the canonical
     * workspace, with no isolated copy, no diff validation and no way to notice
     * an undeclared write. A unit that also promises OUTPUTS is therefore
     * saying two contradictory things, and the kernel believes the quieter one.
     *
     * Off by default because turning it on is a migration: every such unit
     * needs an envelope wide enough for what its command really writes, and a
     * read set wide enough to work from an isolated copy. Declaring the switch
     * is what makes that migration finishable — a workflow can turn it on once
     * and never regress — rather than a warning everyone learns to scroll
     * past. `malaclaw flow validate` reports the offenders either way. */
    require_declared_effects: z.boolean().optional(),
    // Global cap on concurrently running foreach items across the workflow.
    max_parallel: z.number().int().min(1).default(2),
    runtime_policy: RuntimePolicy.optional(),
    model_tiers: z.record(ModelTier).optional(),
    // Soft budget for the whole flow; enforcement arrives with real runtimes.
    budget_usd: z.number().positive().optional(),
    run_limits: RunLimits.optional(),
    /** The only actions an LLM planner may select through action_dispatch. */
    tool_catalog: z.array(WorkflowAction).default([]),
    stages: z.array(WorkflowStage).min(1),
  })
  .strict()
  .superRefine((wf, ctx) => {
    const phaseIds = new Set<string>();
    (wf.phase_catalog ?? []).forEach((phase, i) => {
      if (phaseIds.has(phase.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["phase_catalog", i, "id"], message: `Duplicate phase id "${phase.id}"` });
      }
      phaseIds.add(phase.id);
    });
    const seen = new Set<string>();
    wf.stages.forEach((stage, i) => {
      if (seen.has(stage.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["stages", i, "id"],
          message: `Duplicate stage id "${stage.id}"`,
        });
      }
      seen.add(stage.id);
    });
    // A diagnosis target that names no declared stage would fail only when a
    // contract outcome first mapped to `diagnose` — mid-run, after spend.
    wf.stages.forEach((stage, i) => {
      const target = (stage as { on_diagnose?: string }).on_diagnose;
      if (target !== undefined && !seen.has(target)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stages", i, "on_diagnose"],
          message: `on_diagnose "${target}" is not a declared stage id` });
      }
    });
    const actionIds = new Set<string>();
    wf.tool_catalog.forEach((action, i) => {
      if (actionIds.has(action.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tool_catalog", i, "id"], message: `Duplicate action id "${action.id}"` });
      }
      actionIds.add(action.id);
    });
    const checkDispatch = (stage: WorkflowStage, path: Array<string | number>): void => {
      if (phaseIds.size > 0 && stage.phase && !phaseIds.has(stage.phase)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "phase"], message: `Unknown phase "${stage.phase}"` });
      }
      if (stage.type === "action_dispatch") {
        for (const id of stage.allowed_actions) {
          if (!actionIds.has(id)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "allowed_actions"], message: `Unknown catalog action "${id}"` });
          }
        }
      }
      if ("stages" in stage) stage.stages.forEach((child, index) => checkDispatch(child, [...path, "stages", index]));
      if ("steps" in stage) stage.steps.forEach((step, index) => {
        if (phaseIds.size > 0 && step.phase && !phaseIds.has(step.phase)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "steps", index, "phase"], message: `Unknown phase "${step.phase}"` });
        }
      });
    };
    wf.stages.forEach((stage, index) => checkDispatch(stage, ["stages", index]));
    wf.tool_catalog.forEach((action, index) => {
      if (phaseIds.size > 0 && action.phase && !phaseIds.has(action.phase)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tool_catalog", index, "phase"], message: `Unknown phase "${action.phase}"` });
      }
    });
  });

export type WorkflowRetry = z.infer<typeof WorkflowRetry>;
export type StageRunOutcome = z.infer<typeof StageRunOutcome>;
export type ModelTier = z.infer<typeof ModelTier>;
export type RuntimeFallbackCandidate = z.infer<typeof RuntimeFallbackCandidate>;
export type RuntimePolicy = z.infer<typeof RuntimePolicy>;
export type WorkflowCommand = z.infer<typeof WorkflowCommand>;
export type WorkflowStep = z.infer<typeof WorkflowStep>;
export type WorkflowAction = z.infer<typeof WorkflowAction>;
export type StandardStage = z.infer<typeof StandardStage>;
export type ForeachStage = z.infer<typeof ForeachStage>;
export type ActionDispatchStage = z.infer<typeof ActionDispatchStage>;
export type LoopStage = z.infer<typeof LoopStage>;
export type StopOnStagnation = z.infer<typeof StopOnStagnation>;
export type RunLimits = z.infer<typeof RunLimits>;
export type WorkflowPhase = z.infer<typeof WorkflowPhase>;
export type WorkflowStage = z.infer<typeof WorkflowStage>;
export type WorkflowDef = z.infer<typeof WorkflowDef>;

// ── Project manifest (malaclaw.yaml) ───────────────────────────────────

export const ManifestProject = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  attached_agents: z.array(z.string()).optional(),
}).strict();

export const Manifest = z.object({
  version: z.number().default(1),
  project: ManifestProject.optional(),
  workflow: WorkflowDef.optional(),
}).strict();

export type Manifest = z.infer<typeof Manifest>;
export type ManifestProject = z.infer<typeof ManifestProject>;
