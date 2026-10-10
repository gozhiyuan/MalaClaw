import { z } from "zod";
import { MetricCriterion } from "../schema.js";
import { snapshotKey } from "./observations.js";
import { satisfies } from "./acceptance.js";
import { ContractOutcome, blocksWorkspace } from "./outcomes.js";

/** The capability that means "a person, outside this workspace".
 *
 * A block naming it cannot be repaired by dispatching anything: there is no
 * command, and inventing a catalog entry would produce a corrective path that
 * runs nothing. It is resolved by a person, through
 * `malaclaw flow resolve-block`, which records who and what.
 *
 * It lives here, with `raiseBlock`, because the rule that decides which blocks
 * must carry it is the one directly below. */
export const OPERATOR_CAPABILITY = "operator";

export const Block = z.object({
  id: z.string().min(1),
  outcome: ContractOutcome,
  unit_key: z.string().min(1),
  objective: z.string().min(1),
  /** The measurements that made this a block, kept so an operator sees what
   * regressed rather than being told only that something did. */
  before: z.record(z.number().finite()).default({}),
  after: z.record(z.number().finite()).default({}),
  /** The EXACT criteria this block must satisfy again, as the contract
   * expressed them.
   *
   * Reconstructing them from the before/after numbers cannot work: the numbers
   * carry no operator, direction or tolerance, so every objective was rebuilt
   * as `at_least`/`maximize`. For a minimizing metric that inverts the test —
   * an error rate of 0.10 that regressed to 0.20 and was "repaired" to 0.15
   * satisfied `>= 0.10` and cleared the block while still being worse than
   * before. Kept typed so the corrective path judges the objective the unit was
   * actually judged on. */
  criteria: z.array(MetricCriterion).default([]),
  /** Which declared measurement stages produce those criteria, so the
   * corrective path re-measures with what the manifest says produces them
   * rather than with whatever it can find. */
  measurement_stages: z.array(z.string().min(1)).default([]),
  /** Which evaluator produced each protected metric when the block was raised,
   * as `<snapshot key> -> <evaluator digest>`.
   *
   * A number is only comparable to the number it is being compared with. A
   * fresh observation of the same metric from a DIFFERENT evaluator — a rebuilt
   * script, a re-prompted judge, a rubric revision — is not the same
   * measurement, and letting one clear a block accepts a value that was never
   * on the same scale as the one that failed. Recorded per metric, so a block
   * raised before this existed simply has no expectation to enforce. */
  measured_by: z.record(z.string()).default({}),
  /** The observation-store sequence at the moment the block was raised.
   *
   * A block clears on a FRESH measurement. Without a floor, any record in the
   * store satisfied it — a January observation cleared a block raised in
   * September, because nothing said which observations post-date the failure. */
  observed_through: z.number().int().nonnegative().optional(),
  /** Where this block's work came from, when it came from an action dispatch.
   *
   * A corrective repair has to be MATERIALIZED the way the original attempt
   * was — same stage, same action identity, same findings — or the domain
   * compiles a different repair, or none at all. Without this the corrective
   * path had only the static tool-catalog template, which is an authority
   * ceiling rather than a work order: a capability whose materializer writes
   * its repair packet was dispatched with no packet. */
  dispatch: z.object({
    stage_id: z.string().min(1),
    action_id: z.string().min(1),
    tool: z.string().min(1),
    finding_ids: z.array(z.string().min(1)).default([]),
  }).strict().optional(),
  /** Why this block cannot be judged by measurement, when it cannot.
   *
   * Recorded rather than inferred from empty criteria, because "the contract
   * protected nothing numeric" and "the observation store was unreadable at the
   * moment this was raised" call for different things from whoever has to act.
   * Its presence forces the block to be operator-owned. */
  unbindable: z.string().min(1).optional(),
  /** What the attempt actually changed. Without it a corrective action has to
   * guess what to undo. */
  changed_files: z.array(z.string().min(1)).default([]),
  created_at: z.string().datetime(),
  /** The one capability permitted to act while this block stands. */
  corrective_capability: z.string().min(1),
  cleared_by: z.string().min(1).optional(),
  cleared_at: z.string().datetime().optional(),
  /** What was actually done. A block cleared with no recorded decision is
   * indistinguishable from one nobody looked at. */
  resolution: z.string().min(1).optional(),
}).strict();
export type Block = z.infer<typeof Block>;

export type BlockedState = { blocks: Block[] };

/** One definition of the block an uncertain attempt raises, shared by the
 * engine that raises it, the message that names its command, and the
 * reconciliation that clears it. */
export function reconcileBlockId(unitKey: string, invocationId: string): string {
  return `block-${unitKey}-${invocationId}-reconcile`;
}

/** The interrupted invocation a reconciliation block stands for, if known. */
export function reconcileBlockInvocation(block: Block): string | undefined {
  const prefix = `block-${block.unit_key}-`;
  if (block.outcome !== "requires_reconciliation" || !block.id.startsWith(prefix) || !block.id.endsWith("-reconcile")) return undefined;
  const invocation = block.id.slice(prefix.length, -"-reconcile".length);
  return invocation && invocation !== "unknown" ? invocation : undefined;
}

/** The command that can actually clear this block. A reconciliation block is
 * not cleared by a repair or an override: either leaves the attempt uncertain
 * and the next run raises it again. */
function clearingAction(block: Block): string {
  const invocation = reconcileBlockInvocation(block);
  if (invocation) {
    return `inspect ${block.unit_key}'s interrupted attempt, then \`malaclaw flow reconcile-attempt ${block.unit_key} ` +
      `--invocation ${invocation} --not-applied --reason <what you checked> --yes\``;
  }
  return `\`malaclaw flow repair-block ${block.id}\``;
}

export class BlockedWorkspaceError extends Error {
  constructor(readonly blocks: Block[]) {
    super(
      `this workspace is blocked by ${blocks.length} unresolved block(s): ` +
      `${blocks.map((block) => `${block.id} (${block.outcome} on ${block.unit_key})`).join(", ")}. ` +
      `To clear: ${blocks.map(clearingAction).join("; ")}. Ordinary execution is refused ` +
      `because a downstream unit would build on a state nobody decided to keep.`);
    this.name = "BlockedWorkspaceError";
  }
}

/** Raised only for an outcome whose policy is `block`.
 *
 * `pause` halts the run and can be resumed; `block` additionally marks the
 * workspace, because the state on disk is one nobody chose. Raising a block for
 * a merely unmet objective would stop every normal round. */
export function raiseBlock<S extends BlockedState>(state: S, block: z.input<typeof Block>): S {
  const parsed = ownedByWhoeverCanClearIt(Block.parse(block));
  if (!blocksWorkspace(parsed.outcome)) return state;
  return { ...state, blocks: [...state.blocks, parsed] };
}

/** The invariant that keeps a block from being impossible to clear.
 *
 * A block names ONE capability authorized to act on it, and the two kinds of
 * capability need different things to be true:
 *
 *   - An automated corrective capability clears its block by MEASURING. That
 *     requires typed criteria, at least one declared stage that produces them,
 *     and a floor telling fresh evidence from stale. Without all three there is
 *     nothing for a repair to satisfy, however well it runs.
 *   - An operator clears it by deciding, and needs none of that.
 *
 * A block that named an automated capability while carrying no criteria was a
 * genuine dead end, reproduced end to end: `repair-block` refused it and sent
 * the operator to `resolve-block --force`, which refused it right back because
 * the capability was not `operator`. Neither command was wrong; the block was.
 * So the classification is made HERE, once, where the block is created: if
 * measurement cannot answer it, the block belongs to an operator and says so. */
function ownedByWhoeverCanClearIt(block: Block): Block {
  const measurable = block.unbindable === undefined
    && block.criteria.length > 0
    && block.measurement_stages.length > 0
    && block.observed_through !== undefined;
  if (measurable || block.corrective_capability === OPERATOR_CAPABILITY) return block;
  return {
    ...block,
    corrective_capability: OPERATOR_CAPABILITY,
    unbindable: block.unbindable ?? (
      block.criteria.length === 0
        ? `no typed criteria were recorded, so no measurement can decide whether ` +
          `"${block.objective}" is satisfied again`
        : block.measurement_stages.length === 0
          ? `no declared measurement stage produces ${block.criteria
              .map((criterion) => criterion.metric).join(", ")}, so nothing can produce the fresh ` +
            `observation this would clear on`
          : "no observation floor was recorded, so a measurement taken before this block was " +
            "raised cannot be told from one taken after"),
  };
}

export function activeBlocks(state: BlockedState): Block[] {
  return state.blocks.filter((block) => block.cleared_at === undefined);
}

export function assertRunnable(state: BlockedState): void {
  const standing = activeBlocks(state);
  if (standing.length > 0) throw new BlockedWorkspaceError(standing);
}

/** Only the capability the block itself named may act while it stands.
 *
 * A block exists because the workspace holds changes nobody decided to keep, so
 * letting any capability run would be letting the next unit build on them. */
export function authorizedCorrective(
  state: BlockedState, blockId: string, capability: string,
): boolean {
  const block = activeBlocks(state).find((candidate) => candidate.id === blockId);
  return block !== undefined && block.corrective_capability === capability;
}

export function clearBlock<S extends BlockedState>(
  state: S, blockId: string, clearedBy: string, resolution: string,
): S {
  if (!resolution.trim()) {
    throw new Error(`clearing block ${blockId} requires a recorded resolution`);
  }
  return {
    ...state,
    // Cleared, never removed. The history is how a later reader sees that a
    // regression happened and what was done about it.
    blocks: state.blocks.map((block) => block.id === blockId
      ? Block.parse({ ...block, cleared_by: clearedBy, cleared_at: new Date().toISOString(), resolution })
      : block),
  };
}

/** Whether fresh evidence actually satisfies what a block was raised on.
 *
 * The ONE place that decides it, used by the corrective dispatch and by the
 * operator resolution alike. Two independent copies of this rule is how the
 * repair path came to clear blocks the operator path would have refused.
 *
 * Two things it will not do:
 *
 *   - Infer criteria from `before`. A number carries no operator and no
 *     direction, so every objective was rebuilt as `at_least`/`maximize`, and a
 *     minimizing metric was then judged backwards: `error_rate` 0.10 → 0.20 →
 *     "repaired" to 0.15 satisfied `>= 0.10` and cleared, while still being
 *     twice as far from the target as when the block was raised. A block with
 *     no recorded criteria is therefore unclearable by measurement — an
 *     operator override is the only honest way past it.
 *   - Accept an observation that predates the block. Records are matched by
 *     sequence against the floor stamped at the moment of raising, so the
 *     evidence has to have been produced AFTER the failure it is supposed to
 *     answer. Without the floor a January measurement cleared a September
 *     block. */
export type BlockClearance =
  | { cleared: true; satisfied: Array<{ key: string; value: number }> }
  | { cleared: false; reason: string; unsatisfied: Array<{ key: string; observed?: number; needs: string }> };

export function describeCriterion(criterion: MetricCriterion): string {
  const operator = criterion.operator === "at_least" ? ">=" : criterion.operator === "at_most" ? "<=" : "==";
  const tolerance = criterion.tolerance ? ` ±${criterion.tolerance}` : "";
  return `${operator} ${criterion.target}${tolerance}`;
}

export function blockClearance(
  block: Block,
  observations: Array<{
    metric: string; scope_key: string; value: number; sequence: number;
    evaluator_digest?: string;
  }>,
  opts: {
    /** Accept a fresh observation from a different evaluator than the one that
     * raised the block. An operator decision, never a default: the two numbers
     * are not on the same scale, and saying so out loud is the point. */
    allowRebasedEvaluator?: boolean;
    /** A floor HIGHER than the block's own, so evidence must post-date a
     * particular piece of work rather than merely post-dating the failure.
     *
     * The corrective path passes the store's high-water mark at the moment the
     * repair started. Without it, a measurement that landed between the block
     * and the repair — a scheduled re-measurement, another unit's evaluator,
     * an operator running the stage by hand — counted as proof that THIS repair
     * worked. It was reproduced end to end: block at sequence 0, a satisfying
     * observation at sequence 1, a repair whose own measurement came back
     * unavailable, and the block cleared anyway. */
    since?: number;
  } = {},
): BlockClearance {
  if (block.criteria.length === 0) {
    return {
      cleared: false,
      unsatisfied: Object.keys(block.before).map((key) => ({ key: key.trimEnd(), needs: "unknown" })),
      reason:
        `block ${block.id} records no typed criteria, so no measurement can be judged against what it ` +
        `was raised on; resolve it explicitly as an operator override`,
    };
  }
  if (block.observed_through === undefined) {
    return {
      cleared: false,
      unsatisfied: block.criteria.map((criterion) => ({
        key: snapshotKey(criterion.metric, criterion.scope_key), needs: describeCriterion(criterion),
      })),
      reason:
        `block ${block.id} records no observation floor, so a measurement taken BEFORE it was raised ` +
        `cannot be told from one taken after; resolve it explicitly as an operator override`,
    };
  }

  // Fresh only, then latest-wins within what is fresh. Selecting the latest
  // first and checking freshness after would let a stale record shadow a fresh
  // one for the same metric.
  const floor = Math.max(block.observed_through, opts.since ?? -1);
  const fresh = new Map<string, { value: number; sequence: number; evaluatorDigest?: string }>();
  for (const record of observations) {
    if (record.sequence <= floor) continue;
    const key = snapshotKey(record.metric, record.scope_key);
    const held = fresh.get(key);
    if (held === undefined || record.sequence > held.sequence) {
      fresh.set(key, {
        value: record.value, sequence: record.sequence, evaluatorDigest: record.evaluator_digest,
      });
    }
  }

  const rebased: string[] = [];
  const unsatisfied: Array<{ key: string; observed?: number; needs: string }> = [];
  const satisfied: Array<{ key: string; value: number }> = [];
  for (const criterion of block.criteria) {
    const key = snapshotKey(criterion.metric, criterion.scope_key);
    const observed = fresh.get(key);
    if (observed === undefined || !satisfies(criterion, observed.value)) {
      unsatisfied.push({ key, observed: observed?.value, needs: describeCriterion(criterion) });
      continue;
    }
    const raisedBy = block.measured_by[key];
    if (
      opts.allowRebasedEvaluator !== true
      && raisedBy !== undefined && observed.evaluatorDigest !== undefined
      && observed.evaluatorDigest !== raisedBy
    ) {
      rebased.push(key);
      unsatisfied.push({
        key, observed: observed.value,
        needs: `${describeCriterion(criterion)} from the evaluator that raised the block`,
      });
      continue;
    }
    satisfied.push({ key, value: observed.value });
  }
  if (unsatisfied.length > 0) {
    const unmeasured = unsatisfied.filter((entry) => entry.observed === undefined);
    return {
      cleared: false, unsatisfied,
      reason: unmeasured.length > 0
        ? `no measurement newer than ${opts.since !== undefined && opts.since > block.observed_through
            ? "this corrective attempt" : "the block"} reports ` +
          `${unmeasured.map((entry) => entry.key).join(", ")}`
        : rebased.length === unsatisfied.length
          ? `${rebased.join(", ")} was remeasured by a different evaluator than the one that raised ` +
            `this block, so the two values are not on the same scale`
          : `the fresh measurement does not satisfy ${unsatisfied.map((entry) => entry.key).join(", ")}`,
    };
  }
  return { cleared: true, satisfied };
}
