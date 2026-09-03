import { isMetricCriterion, type Criterion, type MetricCriterion, type MustImprove, type VerificationCriterion } from "../schema.js";
import type { ContractOutcome } from "./outcomes.js";
import { snapshotKey } from "./observations.js";

/** Metric criteria only. A verification criterion has no value to compare;
 * the kernel reads its recorded outcome instead. */
export function satisfies(criterion: MetricCriterion, value: number): boolean {
  if (criterion.operator === "at_least") return value >= criterion.target - criterion.tolerance;
  if (criterion.operator === "at_most") return value <= criterion.target + criterion.tolerance;
  // Exact float equality is never the right test for a ratio or a score.
  return Math.abs(value - criterion.target) <= criterion.tolerance;
}

/** `equals` is two-sided and measured as closed DISTANCE. Treating it like
 * `at_least` reports movement in the wrong direction whenever the value starts
 * above the target. */
export function closedGapFraction(criterion: MetricCriterion, before: number, after: number): number {
  if (criterion.operator === "equals") {
    const gap = Math.abs(criterion.target - before);
    return gap === 0 ? 1 : (gap - Math.abs(criterion.target - after)) / gap;
  }
  const gap = criterion.operator === "at_most" ? before - criterion.target : criterion.target - before;
  if (gap <= 0) return 1;
  return (criterion.operator === "at_most" ? before - after : after - before) / gap;
}

export function absoluteProgress(criterion: MetricCriterion, before: number, after: number): number {
  if (criterion.operator === "equals") {
    return Math.abs(criterion.target - before) - Math.abs(criterion.target - after);
  }
  return criterion.operator === "at_most" ? before - after : after - before;
}

export type ContractInput = {
  /** Both kinds. Partitioned below before anything numeric happens. */
  acceptance: Criterion[];
  /** Metric objectives only. "Improve by 30% of the remaining gap" has no
   * meaning for a check that either passes or does not. */
  must_improve: MustImprove[];
  /** Metric objectives only, for the same reason: preservation is measured as
   * a value that must not regress. A verification that must keep passing is
   * expressed as an acceptance criterion on the unit that could break it. */
  must_preserve: MetricCriterion[];
  /** metric+scope -> value. Keys come from snapshotKey(). */
  before: Map<string, number>;
  after: Map<string, number>;
  attempts: number;
  /** Keys whose measurement is deferred past this unit. */
  pending: string[];
  /** Keys whose measurement failed outright. */
  unavailable: string[];
  /** Verification outcomes recorded after the attempt, keyed by
   * verificationKey(). A verification with no entry has not been re-run, which
   * is measurement_failed rather than a pass. */
  verifications?: Map<string, VerificationOutcome>;
  /** verificationKey() -> the request id this attempt issued for it, from the
   * attempt journal. A criterion with no entry here was never requested, and a
   * result answering some other request cannot satisfy it. */
  verification_requests?: Map<string, string>;
};

/** What the kernel knows about one verification. It never runs one itself and
 * never interprets `verification_id`; the domain layer records this.
 *
 * The status is preserved rather than collapsed to a boolean. Four states send
 * a round four different ways, and flattening them loses the distinction
 * between "the check found a defect", "nobody has run it yet" and "it could
 * not run". */
export type VerificationOutcome = {
  status: "passed" | "failed" | "deferred" | "unavailable";
  /** The request this result answers, checked against the request this attempt
   * actually issued. Carrying the field without comparing it would leave the
   * binding decorative. */
  request_id: string;
};

const key = (criterion: { metric: string; scope_key: string }) => snapshotKey(criterion.metric, criterion.scope_key);

/** Verification identity, kept separate from the metric keyspace so a
 * verification_id can never collide with a metric name. */
export const verificationKey = (criterion: VerificationCriterion): string =>
  `verification:${criterion.verification_id}:${criterion.scope_key}`;

/** Resolves one criterion against the outcome bound to this attempt.
 *
 * Each status maps to a distinct kernel state. `missing` is reserved for a
 * criterion with no result at all — nobody ran it and nobody said why — which
 * is a measurement failure rather than a pending one. */
function verificationState(
  criterion: VerificationCriterion,
  outcomes: Map<string, VerificationOutcome>,
  requests: Map<string, string>,
): "satisfied" | "unsatisfied" | "pending" | "unavailable" | "missing" {
  const id = verificationKey(criterion);
  const expected = requests.get(id);
  // No request was issued for this criterion, so nothing could have answered
  // it. Reporting that as anything but unknown would accept a contract the
  // kernel never actually tested.
  if (expected === undefined) return "missing";
  const outcome = outcomes.get(id);
  if (!outcome) return "missing";
  // The binding, enforced. A result answering an earlier request describes an
  // earlier state of the workspace, whatever its gate and scope say.
  if (outcome.request_id !== expected) return "missing";
  if (outcome.status === "deferred") return "pending";
  if (outcome.status === "unavailable") return "unavailable";
  return (outcome.status === "passed") === criterion.expect_pass ? "satisfied" : "unsatisfied";
}

/** The kernel knows nothing about what any metric means; it compares numbers
 * against compiled criteria and returns a typed outcome. */
export function evaluateContract(input: ContractInput): ContractOutcome {
  if (input.acceptance.length === 0 && input.must_improve.length === 0 && input.must_preserve.length === 0) {
    return "not_applicable";
  }

  // Partition once, before anything numeric happens. Every arithmetic path
  // below sees only metric criteria, so a verification criterion can never
  // reach snapshotKey() or satisfies().
  const metricAcceptance = input.acceptance.filter(isMetricCriterion);
  const verifyAcceptance = input.acceptance.filter(
    (criterion): criterion is VerificationCriterion => criterion.kind === "verification");

  // A protected metric with no observation has not been preserved; it is
  // unknown. Reporting that as a pass is the failure this rule exists to stop.
  const protectedMissing = input.must_preserve.filter((criterion) => !input.after.has(key(criterion)));
  const regressed = input.must_preserve.some((criterion) => {
    const after = input.after.get(key(criterion));
    return after !== undefined && !satisfies(criterion, after);
  });
  const advanced = metricAcceptance.some((criterion) => {
    const before = input.before.get(key(criterion));
    const after = input.after.get(key(criterion));
    if (before === undefined || after === undefined) return false;
    return absoluteProgress(criterion, before, after) > 0;
  });

  // A regression is the most consequential fact about an attempt and reports
  // even when other measurements are outstanding.
  if (regressed) return advanced ? "partially_improved_with_regression" : "regressed";
  if (protectedMissing.length > 0) return "measurement_failed";

  // A must_improve policy names an objective that must have an acceptance
  // criterion behind it. Without one, metricAcceptance is empty and `every`
  // below is vacuously true, so an unchanged value reports accepted — the
  // contract asked for improvement and got none.
  for (const policy of input.must_improve) {
    const matching = metricAcceptance.filter((criterion) => key(criterion) === key(policy));
    if (matching.length !== 1) {
      throw new Error(
        `must_improve names ${key(policy)} with ${matching.length} matching acceptance criteria; ` +
        `exactly one is required, or the policy has nothing to improve toward`);
    }
  }

  // must_improve names metric objectives, so its keys join the metric ones.
  const required = [...metricAcceptance, ...input.must_improve].map(key);
  if (required.some((k) => input.unavailable.includes(k))) return "measurement_failed";
  if (required.some((k) => input.pending.includes(k))) return "pending_verification";
  if (required.some((k) => !input.after.has(k))) return "measurement_failed";

  // Each verification status maps to its own kernel state. Collapsing deferred
  // and unavailable into one would report a check that has not run yet as a
  // failed measurement, ending a round that should have waited for it.
  const verified = verifyAcceptance.map((criterion) =>
    verificationState(criterion, input.verifications ?? new Map(), input.verification_requests ?? new Map()));
  if (verified.includes("unavailable") || verified.includes("missing")) return "measurement_failed";
  if (verified.includes("pending")) return "pending_verification";

  const metricsMet = metricAcceptance.every((criterion) => satisfies(criterion, input.after.get(key(criterion))!));
  if (metricsMet && verified.every((state) => state === "satisfied")) {
    return "accepted";
  }

  let anyImproved = false;
  for (const policy of input.must_improve) {
    const criterion = metricAcceptance.find((candidate) => key(candidate) === key(policy));
    if (!criterion) continue;
    // A missing baseline is unknown, not zero. Assuming zero turns "we never
    // measured this before" into "it improved from nothing".
    const before = input.before.get(key(policy));
    const after = input.after.get(key(policy))!;
    if (before === undefined) continue;
    if (absoluteProgress(criterion, before, after) < policy.min_absolute_delta) continue;
    if (closedGapFraction(criterion, before, after) < policy.min_gap_fraction) continue;
    anyImproved = true;
  }
  if (anyImproved) return "improved";

  return input.must_improve.some((policy) => input.attempts >= policy.max_attempts)
    ? "strategy_exhausted" : "unmet";
}
