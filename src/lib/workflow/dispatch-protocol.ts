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

/** Compared in the probe's own units. An absent ceiling is unbounded, never
 * zero: an unset limit means nobody has expressed an opinion, and reading that
 * as "no calls allowed" would refuse every round. */
export function affordable(
  estimate: { model_calls: number; renders: number },
  limits: { max_model_calls?: number; max_renders?: number },
): boolean {
  if (limits.max_model_calls !== undefined && estimate.model_calls > limits.max_model_calls) return false;
  if (limits.max_renders !== undefined && estimate.renders > limits.max_renders) return false;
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
});
export type ActionInstance = z.infer<typeof ActionInstance>;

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

export function parseActionInstance(raw: unknown): ActionInstance {
  return ActionInstance.parse(raw);
}

export function parseMaterializationResult(raw: unknown): MaterializationResult {
  const kind = (raw as { kind?: unknown } | null)?.kind;
  // Routed on the discriminator rather than tried in order, so a malformed
  // action instance cannot be silently reported as an operator blocker.
  if (kind === "operator_required") return OperatorRequiredBlocker.parse(raw);
  return ActionInstance.parse(raw);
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
