import { z } from "zod";

export const ValidatorSeverity = z.enum(["info", "warning", "error"]);
export type ValidatorSeverity = z.infer<typeof ValidatorSeverity>;

/**
 * One structured validator finding.
 *
 * `message` is deliberately the complete human-readable line — exactly what
 * `ValidatorReport.findings[]` has always contained. The structured fields are
 * additive metadata around it, so retry prompts, failure records and every
 * existing test keep seeing the same strings while the engine and dashboard
 * gain something machine-readable to reason about.
 */
export const ValidatorFinding = z.object({
  /** Stable machine code, e.g. "required_output_exists", "json_schema". */
  code: z.string().min(1),
  /** Human-readable line shown to the worker and the operator. */
  message: z.string().min(1),
  severity: ValidatorSeverity.default("error"),
  /** Whether re-running the worker could plausibly fix this. A broken schema
   *  file or an unknown validator name cannot be fixed by retrying. */
  retryable: z.boolean().default(true),
  /** Workspace-relative artifact the finding is about, when known. */
  artifact: z.string().optional(),
  /** Which validator produced it: a built-in id or a command label. */
  source: z.string().optional(),
}).strict();
export type ValidatorFinding = z.infer<typeof ValidatorFinding>;

/** Convenience constructor with the common defaults applied. */
export function finding(
  code: string,
  message: string,
  extra: Partial<Omit<ValidatorFinding, "code" | "message">> = {},
): ValidatorFinding {
  return {
    code,
    message,
    severity: extra.severity ?? "error",
    retryable: extra.retryable ?? true,
    ...(extra.artifact !== undefined ? { artifact: extra.artifact } : {}),
    ...(extra.source !== undefined ? { source: extra.source } : {}),
  };
}

/** Only error-severity findings block a stage; warnings and info are advisory. */
export function isBlocking(item: ValidatorFinding): boolean {
  return item.severity === "error";
}

/**
 * The structured protocol an external validator may speak on its final stdout
 * line, as an alternative to the legacy "nonzero exit + text output" contract.
 *
 * ```json
 * {"protocol":1,"pass":false,"findings":[
 *   {"code":"missing_evidence_locator","message":"chapter-2 cites source-17 without an exact locator",
 *    "retryable":true,"severity":"error"}]}
 * ```
 */
export const ValidatorProtocolResponse = z.object({
  protocol: z.literal(1),
  pass: z.boolean(),
  findings: z.array(z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    severity: ValidatorSeverity.default("error"),
    retryable: z.boolean().default(true),
    artifact: z.string().optional(),
  }).strict()).default([]),
  /** Free-form counters a validator wants surfaced; not interpreted here. */
  metrics: z.record(z.number()).optional(),
}).strict();
export type ValidatorProtocolResponse = z.infer<typeof ValidatorProtocolResponse>;
