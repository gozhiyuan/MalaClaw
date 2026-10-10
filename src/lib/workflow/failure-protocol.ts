import { z } from "zod";
import { FailureClass } from "./failures.js";

/** Opt-in script failure protocol. This is not a success/acceptance envelope.
 * A worker can request a bounded retry or explain why repeating it is futile;
 * it cannot relax permissions, validators, budgets, or release gates.
 */
export const SCRIPT_FAILURE_PREFIX = "MALACLAW_FAILURE_V1 ";
export const WorkerFailure = z.object({
  version: z.literal(1),
  code: z.string().regex(/^[a-z][a-z0-9_]{0,99}$/),
  failure_class: FailureClass,
  message: z.string().min(1).max(2_000),
  remediation: z.string().min(1).max(2_000),
  retryable: z.boolean(),
}).strict();
export type WorkerFailure = z.infer<typeof WorkerFailure>;

export function encodeWorkerFailure(failure: WorkerFailure): string {
  return SCRIPT_FAILURE_PREFIX + JSON.stringify(WorkerFailure.parse(failure));
}

export function decodeWorkerFailure(output: string): WorkerFailure | undefined {
  const lines = output.split(/\r?\n/).filter((line) => line.startsWith(SCRIPT_FAILURE_PREFIX));
  if (lines.length === 0) return undefined;
  try {
    if (lines.length !== 1 || lines[0]!.length > 16_384) throw new Error("invalid envelope count or size");
    return WorkerFailure.parse(JSON.parse(lines[0]!.slice(SCRIPT_FAILURE_PREFIX.length)));
  } catch {
    // Never reflect arbitrary output into public diagnostics on malformed data.
    return {
      version: 1, code: "invalid_failure_protocol", failure_class: "deterministic_contract",
      message: "Script emitted an invalid or ambiguous structured failure envelope.",
      remediation: "Fix the script's version-1 failure envelope before retrying this operation.",
      retryable: false,
    };
  }
}
