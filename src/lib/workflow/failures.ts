import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const FailureClass = z.enum([
  "deterministic_contract",
  "llm_contract",
  "evidence_quality",
  "external_environment",
  "operator_state",
  "unknown",
]);
export type FailureClass = z.infer<typeof FailureClass>;

export const FlowFailure = z.object({
  version: z.literal(1),
  ts: z.string().datetime(),
  stage: z.string().min(1),
  attempt: z.number().int().positive().optional(),
  failure_class: FailureClass,
  code: z.string().min(1),
  message: z.string().min(1),
  remediation: z.string().min(1),
  recoverable: z.boolean(),
}).strict();
export type FlowFailure = z.infer<typeof FlowFailure>;

export async function appendFlowFailure(
  workspaceDir: string,
  failure: Omit<FlowFailure, "version" | "ts">,
): Promise<FlowFailure> {
  const record = FlowFailure.parse({ version: 1, ts: new Date().toISOString(), ...failure });
  const target = path.join(workspaceDir, "reports", "failures.ndjson");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.appendFile(target, `${JSON.stringify(record)}\n`, "utf-8");
  return record;
}

export async function readFlowFailures(workspaceDir: string): Promise<FlowFailure[]> {
  const target = path.join(workspaceDir, "reports", "failures.ndjson");
  let raw: string;
  try { raw = await fs.readFile(target, "utf-8"); } catch { return []; }
  return raw.split("\n").filter(Boolean).map((line) => FlowFailure.parse(JSON.parse(line)));
}

/** Codes that mean the WORKFLOW or ENVIRONMENT is wrong, not the artifact.
 *  Retrying the worker cannot fix any of these, so they must not be classified
 *  as an LLM contract failure — that would send the model into a retry loop
 *  against a broken validator or a typo'd validator name. */
const AUTHORING_FAILURE_CODES = new Set([
  "unknown_validator",
  "validator_failed_to_start",
  "validator_timeout",
  "validator_protocol_conflict",
]);

/**
 * Classify a validation failure using structured findings when available.
 *
 * Prefer this over `validationFailureClass()`: a finding that declares itself
 * non-retryable is a deterministic contract problem regardless of how its
 * message happens to read, whereas the string heuristic can only guess.
 */
export function validationFailureClassFromItems(
  runtime: string,
  items: Array<{ code: string; message: string; retryable: boolean; severity: string }>,
): FailureClass {
  const blocking = items.filter((item) => item.severity === "error");
  if (blocking.length === 0) return validationFailureClass(runtime, items.map((i) => i.message));

  if (blocking.some((item) => AUTHORING_FAILURE_CODES.has(item.code) || !item.retryable)) {
    return "deterministic_contract";
  }
  return validationFailureClass(runtime, blocking.map((item) => item.message));
}

export function validationFailureClass(runtime: string, findings: string[]): FailureClass {
  const joined = findings.join("\n").toLowerCase();
  const malformed = /(missing|invalid|parse|schema|required_output|not produced|empty|stale_attempt_output|exited with code|timed out|failed to start)/.test(joined);
  if (malformed) return runtime === "script" ? "deterministic_contract" : "llm_contract";
  return "evidence_quality";
}

export function runtimeFailureClass(outcome: string): FailureClass {
  if (["quota_exhausted", "permission_blocked", "tool_missing", "model_unavailable", "budget_exceeded", "rate_limited", "timeout"].includes(outcome)) {
    return "external_environment";
  }
  if (outcome === "cancelled") return "operator_state";
  return "unknown";
}
