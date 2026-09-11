import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { Criterion, MetricCriterion, matchesEnvelope, type WorkflowCommand } from "../schema.js";
import { runSubprocess } from "./runtimes/subprocess.js";

/** Objectives the domain layer has already judged, read BEFORE actions are
 * selected. The kernel reads a name and a detail string and learns nothing
 * about what either means. */
export const PreDispatchVerdict = z.object({
  version: z.literal(1),
  /** Proven unattainable under the current inputs. Spending a round on one is
   * spending a round on something that cannot succeed. */
  unreachable: z.array(z.object({
    objective: z.string().min(1), detail: z.string().max(2_000).default(""),
  }).strict()).default([]),
  /** A failed check whose producer could not classify the failure. It still
   * needs a next step, and this is how it reaches diagnosis rather than
   * stalling the round. */
  requires_diagnosis: z.array(z.object({
    objective: z.string().min(1), detail: z.string().max(2_000).default(""),
  }).strict()).default([]),
}).strict();
export type PreDispatchVerdict = z.infer<typeof PreDispatchVerdict>;

export async function readVerdict(workspaceDir: string, rel: string): Promise<PreDispatchVerdict> {
  return PreDispatchVerdict.parse(JSON.parse(await fs.readFile(path.join(workspaceDir, rel), "utf-8")));
}

export const CostEstimate = z.object({
  version: z.literal(1),
  model_calls: z.number().int().nonnegative(),
  renders: z.number().int().nonnegative(),
}).strict();
export type CostEstimate = z.infer<typeof CostEstimate>;

/** Compared in the probe's own units, against what the RUN has already spent.
 *
 * An absent ceiling is unbounded, never zero: an unset limit means nobody has
 * expressed an opinion, and reading that as "no calls allowed" would refuse
 * every round.
 *
 * `consumed` is what makes the ceiling a run budget rather than a per-round
 * one. Comparing each estimate against the full limit on its own, which is what
 * this did, let ten individually-affordable rounds spend ten times the amount
 * anybody authorized — and every one of them passed the check that existed to
 * prevent exactly that. */
export function affordable(
  estimate: { model_calls: number; renders: number },
  limits: { max_model_calls?: number; max_renders?: number },
  consumed: { model_calls?: number; renders?: number } = {},
): boolean {
  const calls = (consumed.model_calls ?? 0) + estimate.model_calls;
  const renders = (consumed.renders ?? 0) + estimate.renders;
  if (limits.max_model_calls !== undefined && calls > limits.max_model_calls) return false;
  if (limits.max_renders !== undefined && renders > limits.max_renders) return false;
  return true;
}

/** Wire contract §8. What the domain layer returns when it can turn a finding
 * set into work this engine can run. */
export const ActionInstance = z.object({
  version: z.literal(1),
  kind: z.literal("action_instance").default("action_instance"),
  from_template: z.string().min(1),
  action_id: z.string().min(1),
  findings: z.array(z.string().min(1)).min(1),
  scope_key: z.string().default(""),
  reads: z.array(z.string().min(1)).default([]),
  owns: z.array(z.string().min(1)).default([]),
  writes: z.array(z.string().min(1)).default([]),
  acceptance: z.array(Criterion).default([]),
  must_preserve: z.array(MetricCriterion).default([]),
  /** Invariants the domain WOULD have protected, dropped because their
   * evaluator reported the metric unavailable rather than because nobody
   * looked. Named here so a deferred protection is visible in the journal
   * instead of being indistinguishable from an invariant that never existed. */
  deferred_invariants: z.array(z.string().min(1)).default([]),
  /** The packet this dispatch was compiled from, workspace-relative.
   *
   * The worker is given THIS file, not a general description of the capability:
   * the findings, the compiled acceptance, the invariants, the strategies
   * already rejected, and — inside an explicit boundary — whatever externally
   * retrieved material the domain thinks is relevant. A materialized instance
   * whose packet nothing reads is a packet that exists for the tests. The
   * engine checks the location; only the domain knows the contents. */
  packet_path: z.string().min(1).optional(),
  /** The harness tools this dispatch actually needs.
   *
   * Least privilege is expressed here rather than in the catalog because the
   * needed grant varies by effect: the same capability that edits prose in one
   * dispatch fetches a source record in the next. The engine narrows the
   * template's grant to this set and refuses anything the template did not
   * already allow — a request is a downgrade, never a widening. */
  requested_tools: z.array(z.string().min(1)).default([]),
  /** The objective whose diagnosis directive this instance acted on, when it
   * acted on one.
   *
   * Named by the domain rather than inferred by the kernel, because only the
   * domain knows whether the directive actually changed what it compiled. It
   * is what lets the engine mark the directive consumed — so one diagnosis
   * steers exactly one retry instead of every later round — and what makes
   * "diagnosis chose B, and B is what ran" an assertion rather than a hope. */
  applied_directive: z.string().min(1).optional(),
  /** An opaque identifier for THIS attempt, chosen by the domain.
   *
   * The kernel stores it and hands it back with its judgment, and never reads
   * anything into it. It exists because the plan's action id is a GROUPING —
   * the same id is reused by a retry and by a diagnosis-directed replacement —
   * so a ledger keyed on it collapses two different strategies into one and the
   * next diagnosis is told the first was never tried. */
  attempt_ref: z.string().min(1).max(200).optional(),
  /** This dispatch cannot enumerate what it will write.
   *
   * A deterministic bulk writer — a corpus expansion, an index build — creates
   * files whose names do not exist until it runs, so "name the concrete paths"
   * is a rule it cannot satisfy and narrowing it produces an
   * `undeclared_write` on correct work. Setting this lets the instance repeat
   * the template's own patterns; the engine then requires every pattern to be
   * one the template already declared, so the ceiling still holds and the
   * instance can only decline to narrow, never widen. */
  retains_template_envelope: z.boolean().default(false),
  strategy_key: z.array(z.string().min(1)).min(1),
}).strict().superRefine((instance, ctx) => {
  // A materialized repair with no measurable objective is the failure this
  // whole programme exists to remove: work that cannot be shown to have worked.
  if (instance.acceptance.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["acceptance"],
      message: `${instance.action_id} has no acceptance criterion; nothing could ever satisfy it` });
  }
  for (const target of instance.writes) {
    if (!instance.owns.some((pattern) => matchesEnvelope(pattern, target))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["writes"],
        message: `${instance.action_id} writes ${target}, outside its owns envelope` });
    }
  }
  // An instance names the concrete artifacts THIS dispatch touches. A pattern
  // here is authority the domain could not enumerate, and `owns: ["**"]` is
  // indistinguishable from one — so the authority-bearing lists are required to
  // be concrete, and the engine's containment check then compares real paths
  // against the template's declared maximum rather than one glob against
  // another.
  // A pattern here is authority the domain could not enumerate. It is allowed
  // only where the ENGINE can prove it is not a widening — that is, when it
  // repeats one of the selected template's own patterns verbatim, which the
  // engine checks. A deterministic bulk writer legitimately cannot narrow:
  // a corpus expansion writes files whose names do not exist until it runs.
  // What is never allowed is an invented pattern, because `owns: ["**"]` is
  // indistinguishable from one.
  for (const [field, paths] of [["owns", instance.owns], ["writes", instance.writes]] as const) {
    for (const entry of paths) {
      if (entry.includes("*") && !instance.retains_template_envelope) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field],
          message: `${instance.action_id} declares ${field} pattern "${entry}"; a materialized instance ` +
            `names concrete paths unless it declares retains_template_envelope, which the engine ` +
            `then checks against the template's own patterns` });
      }
    }
  }
  for (const entry of [...instance.reads, ...instance.owns, ...instance.writes,
                       ...(instance.packet_path === undefined ? [] : [instance.packet_path])]) {
    if (path.isAbsolute(entry) || entry.split("/").includes("..")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reads"],
        message: `${instance.action_id} names "${entry}", which escapes the workspace` });
    }
  }
});
export type ActionInstance = z.infer<typeof ActionInstance>;

/** The paths in `claimed` that no pattern in `envelope` admits.
 *
 * The kernel's whole authority model rests on this comparison: a catalog
 * template states the maximum a capability may ever touch, and a materialized
 * instance may only ever ask for less. Returning the offending paths rather
 * than a boolean is deliberate — a refusal has to name what was over-claimed,
 * or the domain author cannot tell a typo from a policy decision. */
export function outsideEnvelope(
  claimed: readonly string[], envelope: readonly string[],
): string[] {
  return claimed.filter((target) => !envelope.some((pattern) => matchesEnvelope(pattern, target)));
}

/** The other legitimate answer. Nothing this product owns can install a
 * compiler, so "an operator must act" is a materialization result rather than a
 * failure — and a domain layer returning one while the kernel could parse only
 * an ActionInstance would type-check on its own and fail at the boundary. */
export const OperatorRequiredBlocker = z.object({
  version: z.literal(1),
  kind: z.literal("operator_required"),
  action_id: z.string().min(1),
  findings: z.array(z.string().min(1)).min(1),
  target: z.string().min(1),
  /** What the operator is actually being asked. A blocker with no question is
   * an interruption with no way to resolve it. */
  question: z.string().min(1).max(4_000),
}).strict();
export type OperatorRequiredBlocker = z.infer<typeof OperatorRequiredBlocker>;

export const MaterializationResult = z.discriminatedUnion("kind", [
  ActionInstance.innerType(), OperatorRequiredBlocker,
]);
export type MaterializationResult = ActionInstance | OperatorRequiredBlocker;

/** A rejection the domain author can act on.
 *
 * Zod's own message is a JSON array, and the engine journals the FIRST LINE of
 * an error — so a schema rejection reached the operator as the single character
 * `[`. The refusal has to name the field and the reason on one line, or the
 * check is only as useful as the message that reports it. */
function describeIssues<S extends z.ZodTypeAny>(schema: S, raw: unknown, what: string): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new Error(`${what}: ` + parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; "));
}

export function parseActionInstance(raw: unknown): ActionInstance {
  return describeIssues(ActionInstance, raw, "invalid action instance");
}

export function parseMaterializationResult(raw: unknown): MaterializationResult {
  const kind = (raw as { kind?: unknown } | null)?.kind;
  // Routed on the discriminator rather than tried in order, so a malformed
  // action instance cannot be silently reported as an operator blocker.
  if (kind === "operator_required") {
    return describeIssues(OperatorRequiredBlocker, raw, "invalid operator blocker");
  }
  return parseActionInstance(raw);
}

/** Runs a declared materializer with an explicit request and output path.
 *
 * The transport is part of the protocol: a command with no defined way to
 * receive its input and return its answer can be described but never executed.
 * A non-zero exit, a missing output file, or a result matching neither arm
 * fails the dispatch rather than being partially believed. */
export async function runMaterializer(
  workspaceDir: string,
  stage: { materializer?: WorkflowCommand },
  request: { action_id: string } & Record<string, unknown>,
): Promise<MaterializationResult> {
  if (!stage.materializer) throw new Error("dispatch stage declares no materializer");
  const dir = path.join(workspaceDir, "repair", request.action_id);
  await fs.mkdir(dir, { recursive: true });
  const requestPath = path.join(dir, "request.json");
  const outputPath = path.join(dir, "instance.json");
  await fs.rm(outputPath, { force: true });
  await fs.writeFile(requestPath, `${JSON.stringify(request, null, 2)}\n`, "utf-8");

  const result = await runSubprocess({
    bin: stage.materializer.cmd,
    args: [...stage.materializer.args, "--request", requestPath, "--output", outputPath],
    cwd: workspaceDir,
    timeoutMs: 120_000,
    logPath: path.join(dir, "materializer.log"),
  });
  if (result.code !== 0) {
    throw new Error(`materializer for ${request.action_id} exited with code ${result.code ?? "unknown"}`);
  }
  const raw = await fs.readFile(outputPath, "utf-8").catch(() => null);
  if (raw === null) {
    throw new Error(`materializer for ${request.action_id} wrote no output at ${outputPath}`);
  }
  return parseMaterializationResult(JSON.parse(raw));
}

/** What a diagnosis stage may conclude.
 *
 * A closed vocabulary, because the KERNEL dispatches on it. The engine does not
 * know what any capability or effect name means, but it knows the difference
 * between "try a different strategy" (resume, carrying the directive), "an
 * operator must act" (pause with the question) and "this target cannot be hit"
 * (stop claiming it can). A free-text verdict is a pause nobody can act on, and
 * a validated-then-ignored one — which is what this replaces — is worse: it
 * spends a high-tier model call to produce a file nothing reads.
 *
 * `.strict()` is load-bearing. It is what rejects a smuggled `new_target`:
 * diagnosis chooses a STRATEGY, and an objective met by redefining it is not
 * met. */
export const DIAGNOSIS_DECISIONS = [
  "retry_with_different_effect", "escalate_capability", "operator_required", "target_infeasible",
] as const;

export const DiagnosisResult = z.object({
  version: z.literal(1),
  objective: z.string().min(1),
  decision: z.enum(DIAGNOSIS_DECISIONS),
  detail: z.string().min(1).max(8_000),
  /** Domain vocabulary, opaque here. The kernel carries it to the next
   * materialization and the domain decides what it selects. */
  next_effect: z.string().min(1).optional(),
  next_capability: z.string().min(1).optional(),
  operator_question: z.string().min(1).max(2_000).optional(),
}).strict().superRefine((diagnosis, ctx) => {
  // Each arm has to carry the thing that makes it actionable. An
  // `escalate_capability` with no capability named is a decision the kernel
  // would have to invent the content of, which is precisely what routing must
  // never do.
  const required: Record<string, "next_effect" | "next_capability" | "operator_question" | null> = {
    retry_with_different_effect: "next_effect",
    escalate_capability: "next_capability",
    operator_required: "operator_question",
    target_infeasible: null,
  };
  const field = required[diagnosis.decision];
  if (field !== null && diagnosis[field] === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field],
      message: `${diagnosis.decision} must carry ${field}` });
  }
});
export type DiagnosisResult = z.infer<typeof DiagnosisResult>;

export async function readDiagnosis(workspaceDir: string, rel: string): Promise<DiagnosisResult> {
  return DiagnosisResult.parse(JSON.parse(await fs.readFile(path.join(workspaceDir, rel), "utf-8")));
}

/** How the kernel JUDGED one dispatched attempt, told to the domain layer.
 *
 * The domain keeps the attempt ledger that diagnosis reads, and it knows what
 * strategy each attempt was; only the kernel knows how the attempt turned out.
 * Without this the ledger records every attempt as `dispatched` forever, and
 * the diagnosing unit — the one unit that is supposed to see a whole
 * objective's history — is asked to choose a different strategy from a history
 * in which nothing has yet failed. */
export const AttemptOutcome = z.object({
  version: z.literal(1),
  unit_key: z.string().min(1),
  /** The kernel's name for what was being attempted, in the same form the
   * materialization request and the diagnosis result use. */
  objective: z.string().min(1),
  action_id: z.string().min(1).nullable().default(null),
  /** The domain's own identifier for the attempt being judged, echoed back
   * verbatim. This — not the action id — is what a ledger joins on. */
  attempt_ref: z.string().min(1).nullable().default(null),
  invocation_id: z.string().min(1),
  execution_outcome: z.string().min(1),
  contract_outcome: z.string().min(1),
  at: z.string().datetime(),
}).strict();
export type AttemptOutcome = z.infer<typeof AttemptOutcome>;

/** Reports one judged attempt to the domain layer.
 *
 * Fire-and-report rather than fire-and-forget: a sink that cannot be run is
 * returned as an error string for the caller to journal, because a missing
 * ledger entry degrades the NEXT diagnosis rather than invalidating this
 * attempt — failing the unit here would turn a bookkeeping problem into a lost
 * repair. */
export async function runOutcomeSink(
  workspaceDir: string, command: WorkflowCommand, record: AttemptOutcome, scratchName: string,
): Promise<string | null> {
  const dir = path.join(workspaceDir, ".malaclaw", "attempt-outcomes");
  await fs.mkdir(dir, { recursive: true });
  const recordPath = path.join(dir, `${scratchName}.json`);
  await fs.writeFile(recordPath, `${JSON.stringify(AttemptOutcome.parse(record), null, 2)}\n`, "utf-8");
  const result = await runSubprocess({
    bin: command.cmd,
    args: [...command.args, "--record", recordPath],
    cwd: workspaceDir,
    timeoutMs: 60_000,
    logPath: path.join(dir, `${scratchName}.log`),
  });
  return result.code === 0 ? null : `outcome sink exited with code ${result.code ?? "unknown"}`;
}

/** Asks the domain layer to ANSWER the verification requests this attempt
 * issued.
 *
 * Same transport as the materializer, for the same reason: the kernel knows
 * what it asked and when, and nothing about what any verification id means.
 * The envelope comes back on stdout-free disk so a chatty verifier cannot
 * corrupt it, and the caller ingests it through the ordinary store — the
 * engine allocates sequences, never the domain. */
export async function runVerifier(
  workspaceDir: string,
  command: WorkflowCommand,
  requests: unknown[],
  scratchName: string,
): Promise<string> {
  const dir = path.join(workspaceDir, ".malaclaw", "verification-requests");
  await fs.mkdir(dir, { recursive: true });
  const requestPath = path.join(dir, `${scratchName}.request.json`);
  const outputPath = path.join(dir, `${scratchName}.results.json`);
  await fs.rm(outputPath, { force: true });
  await fs.writeFile(requestPath,
    `${JSON.stringify({ version: 1, requests }, null, 2)}\n`, "utf-8");

  const result = await runSubprocess({
    bin: command.cmd,
    args: [...command.args, "--request", requestPath, "--output", outputPath],
    cwd: workspaceDir,
    timeoutMs: 600_000,
    logPath: path.join(dir, `${scratchName}.log`),
  });
  if (result.code !== 0) {
    throw new Error(`verifier exited with code ${result.code ?? "unknown"}`);
  }
  const exists = await fs.readFile(outputPath, "utf-8").catch(() => null);
  if (exists === null) throw new Error(`verifier wrote no results at ${outputPath}`);
  return outputPath;
}
