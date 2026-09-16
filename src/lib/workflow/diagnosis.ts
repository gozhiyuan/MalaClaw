import type { FailureClass, FlowFailure } from "./failures.js";

/**
 * Turn a recorded failure into something an operator can act on.
 *
 * A run that reports "failed" has told the operator nothing they can use. The
 * engine already separates *execution* outcomes from *contract* outcomes and
 * classifies failures, but that vocabulary stopped at the ledger: the operator
 * brief said "inspect the stage logs" for a rate limit, a malformed model
 * output, a missing dependency and a budget stop alike.
 *
 * Each situation below has one expected behavior and a short list of supported
 * next actions. "Supported" is literal: every action names a command this
 * build actually has, so nobody is sent to invent a recovery procedure while a
 * run is paused.
 *
 * Nothing here reads artifact contents, prompts, environment variables or
 * provider responses, so a diagnosis cannot leak a secret that a failure
 * message happened to carry.
 */

export type Situation =
  | "transient_provider"
  | "malformed_model_output"
  | "missing_dependency"
  | "insufficient_evidence"
  | "human_decision_required"
  | "budget_exhausted"
  | "corrupt_state"
  | "unknown";

export type Diagnosis = {
  situation: Situation;
  /** One line naming what went wrong, in the operator's terms. */
  summary: string;
  /** What the engine will do, or has already done, on its own. */
  expectedBehavior: string;
  /** Commands or decisions this build supports for this situation. */
  nextActions: string[];
  /** Whether continuing without operator input is safe. */
  blocksContinuation: boolean;
  stage?: string;
  artifact?: string;
  /** The contract that was not met, when the failure names one. */
  contract?: string;
};

/** Codes that mean the environment refused, not that the work was wrong. */
const TRANSIENT_CODES = new Set([
  "rate_limited", "timeout", "model_unavailable", "quota_exhausted", "provider_unavailable",
]);

/** Codes that mean the workflow or workspace is wrong, and no retry helps. */
const CONFIGURATION_CODES = new Set([
  "missing_required_input", "missing_visual_input", "unknown_validator",
  "validator_failed_to_start", "validator_protocol_conflict", "json_schema_broken",
  "undeclared_read", "undeclared_write",
]);

/** Codes that mean recorded state cannot be trusted to continue from. */
const CORRUPT_STATE_CODES = new Set([
  "invalid_measurement_envelope", "unissuable_verification", "requires_reconciliation",
  "incompatible_manifest", "stale_attempt_output",
]);

const SITUATIONS: Record<Situation, Omit<Diagnosis, "situation" | "summary" | "stage" | "artifact" | "contract">> = {
  transient_provider: {
    expectedBehavior: "The engine retries with backoff inside the unit's attempt budget, and pauses at a checkpoint rather than discarding committed work if the condition persists.",
    nextActions: [
      "Leave `malaclaw flow supervise` running; it resumes from the checkpoint when the provider recovers.",
      "`malaclaw flow resume` once the provider or quota is available again.",
    ],
    blocksContinuation: false,
  },
  malformed_model_output: {
    expectedBehavior: "The validator findings are injected into the next attempt's prompt as a targeted repair, bounded by the unit's retry budget. Nothing was committed.",
    nextActions: [
      "`malaclaw flow retry` to spend another attempt with the findings attached.",
      "Inspect the named artifact and its repair report to confirm the contract is the one you intended.",
      "If the contract itself is wrong, fix the workflow and re-run `malaclaw validate` before retrying.",
    ],
    blocksContinuation: false,
  },
  missing_dependency: {
    expectedBehavior: "The run stops. This is a workflow or workspace defect, so retrying the worker cannot change the outcome and no attempt is spent pretending otherwise.",
    nextActions: [
      "`malaclaw validate` to see every declared dependency that has no producer.",
      "Fix the producing stage's declaration (or supply the artifact), then `malaclaw flow retry`.",
    ],
    blocksContinuation: true,
  },
  insufficient_evidence: {
    // Deliberately domain-neutral. The kernel knows that a quality objective
    // went unmet after its bounded recovery rounds; what the artifact IS, and
    // what widening the search means for it, belong to the domain layer and
    // arrive through the stage's own report.
    expectedBehavior: "Bounded recovery rounds ran and the objective is still unmet. The run stops here rather than letting downstream stages build on an input that did not reach its target.",
    nextActions: [
      "Read the producing stage's report for which inputs were refused and why.",
      "Widen the stage's declared budget or broaden its inputs, then `malaclaw flow retry`.",
      "Or accept the unmet target deliberately by lowering it in the workflow.",
      "Do not loosen the validator to get past this: an unmet objective is a truthful result, not a gate to weaken.",
    ],
    blocksContinuation: true,
  },
  human_decision_required: {
    expectedBehavior: "The run is paused at an approval gate with a concrete question. No work is lost and nothing proceeds until the question is answered.",
    nextActions: [
      "`malaclaw flow review --batch` to see the pending questions and the artifacts they are about.",
      "`malaclaw flow approve <id>` to answer one explicitly.",
    ],
    blocksContinuation: true,
  },
  budget_exhausted: {
    expectedBehavior: "A configured run limit was reached. The engine paused at a checkpoint; every completed unit is preserved.",
    nextActions: [
      "`malaclaw flow status` for what remains and what has been spent.",
      "Raise the relevant `run_limits` entry deliberately, then `malaclaw flow resume`.",
      "Or stop here: the completed artifacts are intact and inspectable.",
    ],
    blocksContinuation: true,
  },
  corrupt_state: {
    expectedBehavior: "Continuation is blocked. Recorded state disagrees with what the engine can verify, and proceeding would build on something unproven.",
    nextActions: [
      "`malaclaw flow status --verbose` to see which unit's record is inconsistent.",
      "Reconcile the named attempt, or start a fresh version-pinned run reusing only explicitly validated inputs.",
      "Do not force past this: the point of the block is that the artifact cannot be vouched for.",
    ],
    blocksContinuation: true,
  },
  unknown: {
    expectedBehavior: "The failure did not match a known situation, so no automatic recovery is attempted.",
    nextActions: [
      "`malaclaw flow status --verbose` and the unit's attempt log.",
      "Report the failure code so it can be classified; an unclassified failure is a gap in this table, not in the run.",
    ],
    blocksContinuation: true,
  },
};

/** Which situation a recorded failure belongs to. */
export function classifySituation(failure: Pick<FlowFailure, "failure_class" | "code" | "message">): Situation {
  if (TRANSIENT_CODES.has(failure.code)) return "transient_provider";
  if (CONFIGURATION_CODES.has(failure.code)) return "missing_dependency";
  if (CORRUPT_STATE_CODES.has(failure.code)) return "corrupt_state";
  if (failure.code === "budget_exceeded" || failure.code === "run_limit_reached") return "budget_exhausted";
  if (failure.code === "insufficient_evidence" || /\binsufficient_evidence\b/.test(failure.message)) {
    return "insufficient_evidence";
  }
  if (failure.code === "operator_required" || failure.code === "approval_required") return "human_decision_required";

  const byClass: Partial<Record<FailureClass, Situation>> = {
    external_environment: "transient_provider",
    llm_contract: "malformed_model_output",
    deterministic_contract: "missing_dependency",
    evidence_quality: "insufficient_evidence",
    operator_state: "human_decision_required",
  };
  return byClass[failure.failure_class] ?? "unknown";
}

/**
 * Diagnose one failure.
 *
 * The failure's own `message` is NOT copied into the summary. A provider error
 * string can contain a request URL or a header echo, and a diagnosis is a
 * thing operators paste into issues and chat. The stage, artifact and contract
 * are named instead — which is what makes it actionable anyway.
 */
export function diagnose(failure: FlowFailure, context: { artifact?: string; contract?: string } = {}): Diagnosis {
  const situation = classifySituation(failure);
  return {
    situation,
    summary: `${failure.stage}: ${situation.replace(/_/g, " ")} (${failure.code})`,
    stage: failure.stage,
    ...(context.artifact !== undefined ? { artifact: context.artifact } : {}),
    ...(context.contract !== undefined ? { contract: context.contract } : {}),
    ...SITUATIONS[situation],
  };
}

/** Render a diagnosis as the operator-facing block. */
export function renderDiagnosis(diagnosis: Diagnosis): string {
  return [
    `### ${diagnosis.summary}`,
    "",
    ...(diagnosis.artifact ? [`- Artifact: \`${diagnosis.artifact}\``] : []),
    ...(diagnosis.contract ? [`- Failed contract: ${diagnosis.contract}`] : []),
    `- Continuation: ${diagnosis.blocksContinuation ? "blocked until this is answered" : "the engine can proceed on its own"}`,
    "",
    diagnosis.expectedBehavior,
    "",
    "Supported next actions:",
    ...diagnosis.nextActions.map((action) => `- ${action}`),
    "",
  ].join("\n");
}

/**
 * Diagnose a run from its failure ledger, newest first and deduplicated.
 *
 * One unresolved cause usually appears many times: a rate limit across three
 * attempts is one thing to act on, not three. Collapsing by situation keeps
 * the brief short enough that the one blocking item is visible.
 */
export function diagnoseRun(failures: FlowFailure[]): Diagnosis[] {
  const bySituation = new Map<string, Diagnosis>();
  for (const failure of [...failures].reverse()) {
    const diagnosis = diagnose(failure);
    const key = `${diagnosis.situation}:${failure.stage}`;
    if (!bySituation.has(key)) bySituation.set(key, diagnosis);
  }
  // Blocking items first: they are the ones nothing proceeds without.
  return [...bySituation.values()].sort((a, b) => Number(b.blocksContinuation) - Number(a.blocksContinuation));
}
