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

// ── Capability model ─────────────────────────────────────────────────────────

export const CoordinationCapabilities = z.object({
  sessions_spawn: z.boolean().default(false),
  sessions_send: z.boolean().default(false),
});

export const FileAccessCapabilities = z.object({
  write: z.boolean().default(false),
  edit: z.boolean().default(false),
  apply_patch: z.boolean().default(false),
});

export const SystemCapabilities = z.object({
  exec: z.boolean().default(false),
  cron: z.boolean().default(false),
  gateway: z.boolean().default(false),
});

export const Capabilities = z.object({
  coordination: CoordinationCapabilities.default({}),
  file_access: FileAccessCapabilities.default({}),
  system: SystemCapabilities.default({}),
});

// ── Agent definition ─────────────────────────────────────────────────────────

export const AgentDef = z.object({
  id: z.string(),
  version: z.number().default(1),
  name: z.string(),

  identity: z
    .object({
      emoji: z.string().optional(),
      vibe: z.string().optional(),
    })
    .optional(),

  soul: z.object({
    persona: z.string(),
    tone: z.string().optional(),
    boundaries: z.array(z.string()).optional(),
  }),

  model: z.object({
    primary: z.string().default("claude-sonnet-4-5"),
    fallback: z.string().optional(),
  }),

  capabilities: Capabilities.default({}),

  skills: z.array(z.string()).optional(),

  memory: z
    .object({
      private_notes: z.string().optional(),
      shared_reads: z.array(z.string()).optional(),
    })
    .optional(),

  team_role: z
    .object({
      role: z.enum(["lead", "specialist", "reviewer"]),
      delegates_to: z.array(z.string()).optional(),
      reviews_for: z.array(z.string()).optional(),
    })
    .optional(),
});

export type AgentDef = z.infer<typeof AgentDef>;

// ── Team definition ──────────────────────────────────────────────────────────

export const TeamMember = z.object({
  agent: z.string(),
  role: z.enum(["lead", "specialist", "reviewer"]),
  entry_point: z.boolean().optional(),
});

export const GraphEdge = z.object({
  from: z.string(),
  to: z.string(),
  relationship: z.enum(["delegates_to", "requests_review"]),
});

export const TopologyType = z.enum(["star", "lead-reviewer", "pipeline", "peer-mesh"]);
export type TopologyType = z.infer<typeof TopologyType>;

export const CommunicationConfig = z.object({
  topology: TopologyType,
  enforcement: z.enum(["advisory", "strict"]).default("advisory"),
});
export type CommunicationConfig = z.infer<typeof CommunicationConfig>;

export const SharedMemoryFile = z.object({
  path: z.string(),
  access: z.enum(["single-writer", "append-only", "private"]),
  writer: z.string(), // agent ID or "*"
});

export const TeamDef = z.object({
  id: z.string(),
  name: z.string().optional(),
  version: z.number().default(1),
  members: z.array(TeamMember),
  graph: z.array(GraphEdge).optional().default([]),
  communication: CommunicationConfig.optional(),
  shared_memory: z
    .object({
      dir: z.string(),
      files: z.array(SharedMemoryFile),
    })
    .optional(),
});

export type TeamDef = z.infer<typeof TeamDef>;
export type TeamMember = z.infer<typeof TeamMember>;
export type SharedMemoryFile = z.infer<typeof SharedMemoryFile>;

// ── Skill entry ──────────────────────────────────────────────────────────────

export const SkillEnvVar = z.object({
  key: z.string(),
  description: z.string(),
  required: z.boolean().default(true),
  degradation: z.string().optional(),
});

export const SkillEntry = z.object({
  id: z.string(),
  version: z.number().default(1),
  name: z.string(),
  description: z.string().optional(),
  source: z.object({
    type: z.enum(["clawhub", "openclaw-bundled", "local"]),
    url: z.string().optional(),
    pin: z.string().optional(),
  }),
  trust_tier: z.enum(["curated", "community", "local"]),
  requires: z
    .object({
      bins: z.array(z.string()).optional(),
      env: z.array(SkillEnvVar).optional(),
    })
    .optional(),
  disabled_until_configured: z.boolean().default(false),
  install_hints: z.array(z.string()).optional(),
});

export type SkillEntry = z.infer<typeof SkillEntry>;

// ── Pack definition (packs/*.yaml) ──────────────────────────────────────────

export const PackDef = z.object({
  id: z.string(),
  version: z.string(),
  name: z.string(),
  description: z.string().optional(),
  teams: z.array(z.string()),
  default_skills: z.array(z.string()).optional(),
  compatibility: z
    .object({
      openclaw_min: z.string().optional(),
      openclaw_max: z.string().optional(),
      node_min: z.string().optional(),
    })
    .optional(),
});

export type PackDef = z.infer<typeof PackDef>;

// ── Starter definition (starters/*.yaml) ────────────────────────────────────

export const StarterDef = z.object({
  id: z.string(),
  version: z.number().default(1),
  name: z.string(),
  description: z.string(),
  source_usecase: z.string(),
  source_path: z.string().optional(),
  entry_team: z.string(),
  packs: z.array(z.string()).default([]),
  project_skills: z.array(z.string()).default([]),
  installable_skills: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  required_apis: z.array(z.string()).default([]),
  required_capabilities: z.array(z.string()).default([]),
  external_requirements: z.array(z.string()).default([]),
  bootstrap_prompt: z.string().optional(),
});

export type StarterDef = z.infer<typeof StarterDef>;

// ── Demo project metadata (demo-projects/index.yaml) ───────────────────────

export const DemoProjectExecution = z.object({
  default_workflow: z.string(),
  managed_workflow: z.string(),
});

export const DemoProjectDef = z.object({
  id: z.string(),
  starter: z.string(),
  name: z.string(),
  summary: z.string(),
  category: z.string(),
  recommended_mode: z.enum(["default-workflow", "managed-team"]).default("managed-team"),
  source_usecase: z.string(),
  source_path: z.string().optional(),
  entry_team: z.string(),
  packs: z.array(z.string()).default([]),
  project_skills: z.array(z.string()).default([]),
  installable_skills: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  required_apis: z.array(z.string()).default([]),
  required_capabilities: z.array(z.string()).default([]),
  external_requirements: z.array(z.string()).default([]),
  setup_guidance: z.array(z.string()).default([]),
  card_path: z.string(),
  execution: DemoProjectExecution,
});

export const DemoProjectIndex = z.object({
  version: z.number().default(1),
  generated_at: z.string().optional(),
  demos: z.array(DemoProjectDef).default([]),
});

export type DemoProjectDef = z.infer<typeof DemoProjectDef>;
export type DemoProjectIndex = z.infer<typeof DemoProjectIndex>;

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
const workUnitFields = {
  id: workflowId,
  title: z.string().optional(),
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
  model_tier: z.string().optional(),
  command: WorkflowCommand.optional(),
};

// Inner step of a foreach item pipeline. Output paths may use {{item.id}}
// templates — opaque strings here, resolved by the engine.
export const WorkflowStep = z.preprocess(acceptNormalizedOutputs, z.object(workUnitFields).strict().transform(normalizeOutputs));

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
  .transform(normalizeOutputs));

export const ForeachStage = z
  .object({
    type: z.literal("foreach"),
    id: workflowId,
    title: z.string().optional(),
    foreach: z.string().min(1), // path into an artifact, e.g. "outline.sections"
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
    owner: z.string().min(1),
    plan_path: workspacePath,
    outputs: z.array(workspacePath).default(["reports/action-dispatch.json"]),
    /** Hard upper bound across selected actions in one dispatch. */
    max_actions: z.number().int().min(1).max(20).default(6),
    /** Optional narrower allowlist than the workflow catalog. */
    allowed_actions: z.array(workflowId).default([]),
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
    /** Only pause is implemented; the field exists so intent is explicit. */
    on_limit: z.literal("pause").default("pause"),
  })
  .strict();

export const WorkflowDef = z
  .object({
    /** Which generation of the execution IR this manifest targets. Additive
     * field: omitting it means 1, so every pre-existing manifest stays valid.
     * Deliberately excluded from workflowHash() — see docs/workflow-ir.md.
     * A change here is a reset-class change, enforced explicitly by the engine
     * rather than by hash drift. */
    ir_version: z.number().int().min(1).default(1),
    mode: z.string().optional(),
    artifact_type: z.string().optional(),
    // Artifacts supplied by the user or environment (expected to exist)
    // rather than produced by a stage — exempt from provenance warnings.
    external_inputs: z.array(workspacePath).default([]),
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
    const actionIds = new Set<string>();
    wf.tool_catalog.forEach((action, i) => {
      if (actionIds.has(action.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tool_catalog", i, "id"], message: `Duplicate action id "${action.id}"` });
      }
      actionIds.add(action.id);
    });
    const checkDispatch = (stage: WorkflowStage, path: Array<string | number>): void => {
      if (stage.type === "action_dispatch") {
        for (const id of stage.allowed_actions) {
          if (!actionIds.has(id)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "allowed_actions"], message: `Unknown catalog action "${id}"` });
          }
        }
      }
      if ("stages" in stage) stage.stages.forEach((child, index) => checkDispatch(child, [...path, "stages", index]));
    };
    wf.stages.forEach((stage, index) => checkDispatch(stage, ["stages", index]));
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
export type WorkflowStage = z.infer<typeof WorkflowStage>;
export type WorkflowDef = z.infer<typeof WorkflowDef>;

// ── Project manifest (malaclaw.yaml) ───────────────────────────────────

export const ManifestProject = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  starter: z.string().optional(),
  entry_team: z.string().optional(),
  attached_agents: z.array(z.string()).optional(),
});

export const ManifestPackRef = z.object({
  id: z.string(),
  version: z.string().optional(),
  overrides: z.record(z.string()).optional(),
});

export const ManifestSkillRef = z.object({
  id: z.string(),
  env: z.record(z.enum(["required", "optional"])).optional(),
  targets: z.object({
    agents: z.array(z.string()).optional(),
    teams: z.array(z.string()).optional(),
  }).optional(),
});

export const RuntimeTarget = z.enum(["openclaw", "claude-code", "codex", "clawteam"]);
export type RuntimeTarget = z.infer<typeof RuntimeTarget>;

export const Manifest = z.object({
  version: z.number().default(1),
  runtime: RuntimeTarget.default("openclaw"),
  project: ManifestProject.optional(),
  packs: z.array(ManifestPackRef).optional().default([]),
  skills: z.array(ManifestSkillRef).optional().default([]),
  workflow: WorkflowDef.optional(),
});

export type Manifest = z.infer<typeof Manifest>;
export type ManifestPackRef = z.infer<typeof ManifestPackRef>;
export type ManifestProject = z.infer<typeof ManifestProject>;

// ── Lockfile (malaclaw.lock) ───────────────────────────────────────────

export const LockedProject = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  starter: z.string().optional(),
  entry_team: z.string().optional(),
  attached_agents: z.array(z.string()).optional(),
  project_dir: z.string().optional(),
});

export const LockedAgent = z.object({
  id: z.string(),
  workspace: z.string(),
  agent_dir: z.string(),
});

export const LockedPack = z.object({
  type: z.literal("pack"),
  id: z.string(),
  project_id: z.string().optional(),
  source_id: z.string().optional(),
  team_id: z.string().optional(),
  version: z.string(),
  checksum: z.string().optional(),
  agents: z.array(LockedAgent),
});

export const LockedSkill = z.object({
  type: z.literal("skill"),
  id: z.string(),
  version: z.string(),
  status: z.enum(["active", "inactive", "failed"]),
  missing_env: z.array(z.string()).optional(),
  install_error: z.string().optional(),
});

export const Lockfile = z.object({
  version: z.number().default(1),
  generated_at: z.string().optional(),
  project: LockedProject.optional(),
  packs: z.array(LockedPack).optional().default([]),
  skills: z.array(LockedSkill).optional().default([]),
});

export type Lockfile = z.infer<typeof Lockfile>;
export type LockedProject = z.infer<typeof LockedProject>;
export type LockedPack = z.infer<typeof LockedPack>;
export type LockedSkill = z.infer<typeof LockedSkill>;
export type LockedAgent = z.infer<typeof LockedAgent>;

// ── Runtime registry (~/.malaclaw/runtime.json) ───────────────────────

export const RuntimeEntryPoint = z.object({
  team_id: z.string(),
  agent_id: z.string(),
  openclaw_agent_id: z.string(),
  agent_name: z.string().optional(),
});

export const RuntimeAttachedAgent = z.object({
  id: z.string(),
  name: z.string().optional(),
  workspace: z.string().optional(),
  agent_dir: z.string().optional(),
  source: z.enum(["project-attached", "openclaw-native", "store-managed"]),
});

export const RuntimeProject = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  starter: z.string().optional(),
  entry_team: z.string().optional(),
  project_dir: z.string(),
  manifest_path: z.string().optional(),
  lockfile_path: z.string().optional(),
  packs: z.array(z.string()).default([]),
  skills: z.array(z.string()).default([]),
  entry_points: z.array(RuntimeEntryPoint).default([]),
  attached_agents: z.array(RuntimeAttachedAgent).default([]),
  updated_at: z.string(),
});

export const RuntimeState = z.object({
  version: z.number().default(1),
  projects: z.array(RuntimeProject).default([]),
});

export type RuntimeEntryPoint = z.infer<typeof RuntimeEntryPoint>;
export type RuntimeAttachedAgent = z.infer<typeof RuntimeAttachedAgent>;
export type RuntimeProject = z.infer<typeof RuntimeProject>;
export type RuntimeState = z.infer<typeof RuntimeState>;

// ── Skill inventory (~/.malaclaw/skills-index.json) ───────────────────

export const DiscoveredSkill = z.object({
  id: z.string(),
  name: z.string().optional(),
  source: z.enum(["template", "openclaw-workspace", "openclaw-global", "store-cache"]),
  path: z.string(),
  version: z.string().optional(),
  managed_by_store: z.boolean().default(false),
});

export const SkillInventory = z.object({
  version: z.number().default(1),
  updated_at: z.string().optional(),
  skills: z.array(DiscoveredSkill).default([]),
});

export type DiscoveredSkill = z.infer<typeof DiscoveredSkill>;
export type SkillInventory = z.infer<typeof SkillInventory>;

/* ── Runtime & Telemetry ─────────────────────────────── */

export const AgentTelemetry = z.object({
  agentId: z.string(),
  runtime: RuntimeTarget,
  status: z.enum(["idle", "working", "error", "offline"]),
  detail: z.string().optional(),
  updatedAt: z.string(),               // ISO 8601
  sessionId: z.string().optional(),
  pid: z.number().optional(),
  workspaceDir: z.string().optional(),
  lastHeartbeatAt: z.string().optional(), // ISO 8601
  ttlSeconds: z.number().default(300),
  source: z.enum(["gateway", "clawteam", "heartbeat", "manual"]).default("manual"),
});
export type AgentTelemetry = z.infer<typeof AgentTelemetry>;
