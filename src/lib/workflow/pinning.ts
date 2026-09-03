import crypto from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./canonical.js";
import { workflowHash } from "./hash.js";
import type { WorkflowDef } from "../schema.js";

/** Everything that decides what a run MEANS.
 *
 * A resume under a changed definition silently mixes two runs: half the
 * observations were taken under one prompt set, evaluator configuration and
 * model profile, and half under another, while the acceptance arithmetic
 * compares them as though they were one measurement series. */
export const RunPin = z.object({
  ir_version: z.number().int().positive(),
  manifest_digest: z.string().min(1),
  /** Domain registry generations. Opaque to the kernel — it compares them and
   * never interprets them. */
  registry_versions: z.record(z.string().min(1)).default({}),
  prompt_versions: z.record(z.string().min(1)).default({}),
  model_profile: z.string().min(1),
  evaluator_configuration: z.string().min(1),
  tool_versions: z.record(z.string().min(1)).default({}),
}).strict();
export type RunPin = z.infer<typeof RunPin>;

export type PinEnvironment = Omit<RunPin, "ir_version" | "manifest_digest">;

export function computePin(workflow: WorkflowDef, environment: PinEnvironment): RunPin {
  return RunPin.parse({
    ir_version: workflow.ir_version,
    manifest_digest: workflowHash(workflow),
    ...environment,
  });
}

export function pinDigest(pin: RunPin): string {
  return crypto.createHash("sha256").update(canonicalJson(RunPin.parse(pin))).digest("hex");
}

export class PinMismatchError extends Error {
  constructor(readonly drifted: string[]) {
    super(
      `this run was pinned to a different definition; ${drifted.join(", ")} drifted. ` +
      `Resuming would mix observations taken under two definitions in one acceptance ` +
      `comparison. Re-run with \`--reset\` to start a new run under the current ` +
      `definition, which is an explicit migration rather than a silent one.`);
    this.name = "PinMismatchError";
  }
}

/** Names WHAT drifted, not merely that something did.
 *
 * A digest comparison alone tells an operator to reset without saying why,
 * which is a pause they cannot act on. */
export function assertPinMatches(recorded: RunPin, current: RunPin): void {
  const drifted: string[] = [];
  for (const field of Object.keys(RunPin.shape) as Array<keyof RunPin>) {
    if (canonicalJson(recorded[field]) !== canonicalJson(current[field])) drifted.push(field);
  }
  if (drifted.length > 0) throw new PinMismatchError(drifted);
}
