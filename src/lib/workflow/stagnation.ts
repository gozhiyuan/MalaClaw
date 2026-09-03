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

export function recordAttempt(
  state: StagnationState, objective: string, fingerprint: string,
  outcome: ContractOutcome, before: number, after: number,
): { state: StagnationState; progress: ObjectiveProgress } {
  const held = state[objective] ?? ObjectiveProgress.parse({ objective });
  if (!COUNTS.has(outcome)) return { state, progress: held };
  const advanced = outcome === "accepted" || outcome === "improved";
  const progress = ObjectiveProgress.parse({
    objective,
    before: held.before ?? before,
    after,
    consecutive_unmet: advanced ? 0 : held.consecutive_unmet + 1,
    strategies_attempted: held.strategies_attempted.includes(fingerprint)
      ? held.strategies_attempted : [...held.strategies_attempted, fingerprint],
  });
  return { state: { ...state, [objective]: progress }, progress };
}

export function isRepeatedStrategy(state: StagnationState, objective: string, fingerprint: string): boolean {
  return (state[objective]?.strategies_attempted ?? []).includes(fingerprint);
}
