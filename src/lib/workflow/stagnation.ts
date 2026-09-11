import crypto from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./canonical.js";
import type { MetricCriterion } from "../schema.js";
import type { ContractOutcome } from "./outcomes.js";

export const ObjectiveProgress = z.object({
  objective: z.string().min(1),
  before: z.number().finite().optional(),
  after: z.number().finite().optional(),
  consecutive_unmet: z.number().int().nonnegative().default(0),
  strategies_attempted: z.array(z.string().min(1)).default([]),
}).strict();
export type ObjectiveProgress = z.infer<typeof ObjectiveProgress>;
export type StagnationState = Record<string, ObjectiveProgress>;

/** Objective identity includes scope, target and the artifacts involved.
 * Keyed on the metric alone, progress at one scope resets the counter for
 * every other scope — a slow crawl wearing the appearance of progress. */
export function objectiveKey(criterion: MetricCriterion, findingIds: string[], artifactIds: string[]): string {
  return crypto.createHash("sha256").update(canonicalJson({
    metric: criterion.metric, scope_key: criterion.scope_key, operator: criterion.operator,
    target: criterion.target, findings: [...findingIds].sort(), artifacts: [...artifactIds].sort(),
  })).digest("hex").slice(0, 32);
}

export function strategyFingerprint(objective: string, template: string, effect: string): string {
  return crypto.createHash("sha256").update(canonicalJson([objective, template, effect]))
    .digest("hex").slice(0, 32);
}

/** Outcomes that represent a strategy actually having been tried. An
 * infrastructure interruption is not one: counting a quota pause as a failed
 * strategy burns the objective's attempt budget on an unrelated event. */
const COUNTS: ReadonlySet<ContractOutcome> = new Set<ContractOutcome>([
  "unmet", "stalled", "improved", "accepted", "regressed",
  "partially_improved_with_regression", "strategy_exhausted",
]);

/** `before` and `after` are optional because a measurement that was never
 * taken has no value. Substituting zero for it invented a progress history:
 * an unmeasured objective looked like one sitting at zero, and the next
 * attempt looked like an improvement from it. */
export function recordAttempt(
  state: StagnationState, objective: string, fingerprint: string,
  outcome: ContractOutcome, before: number | undefined, after: number | undefined,
): { state: StagnationState; progress: ObjectiveProgress } {
  const held = state[objective] ?? ObjectiveProgress.parse({ objective });
  if (!COUNTS.has(outcome)) return { state, progress: held };
  const advanced = outcome === "accepted" || outcome === "improved";
  const progress = ObjectiveProgress.parse({
    objective,
    before: held.before ?? before,
    after: after ?? held.after,
    consecutive_unmet: advanced ? 0 : held.consecutive_unmet + 1,
    strategies_attempted: held.strategies_attempted.includes(fingerprint)
      ? held.strategies_attempted : [...held.strategies_attempted, fingerprint],
  });
  return { state: { ...state, [objective]: progress }, progress };
}

/** A strategy is "repeated" only when it was already tried AND the objective
 * did not move. Firing on the fingerprint alone rejected the second attempt of
 * a strategy that was working, which made `improved -> retry` unreachable: the
 * kernel would say "keep going" and then refuse the next attempt. An advancing
 * attempt resets consecutive_unmet, so that counter is the record of whether
 * the objective actually changed. */
export function isRepeatedStrategy(state: StagnationState, objective: string, fingerprint: string): boolean {
  const held = state[objective];
  if (!held?.strategies_attempted.includes(fingerprint)) return false;
  return held.consecutive_unmet > 0;
}
