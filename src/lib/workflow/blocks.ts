import { z } from "zod";
import { ContractOutcome, blocksWorkspace } from "./outcomes.js";

export const Block = z.object({
  id: z.string().min(1),
  outcome: ContractOutcome,
  unit_key: z.string().min(1),
  objective: z.string().min(1),
  /** The measurements that made this a block, kept so an operator sees what
   * regressed rather than being told only that something did. */
  before: z.record(z.number().finite()).default({}),
  after: z.record(z.number().finite()).default({}),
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

export class BlockedWorkspaceError extends Error {
  constructor(readonly blocks: Block[]) {
    super(
      `this workspace is blocked by ${blocks.length} unresolved block(s): ` +
      `${blocks.map((block) => `${block.id} (${block.outcome} on ${block.unit_key})`).join(", ")}. ` +
      `Run \`malaclaw flow repair-block\` to inspect and clear them; ordinary execution is refused ` +
      `because a downstream unit would build on a state nobody decided to keep.`);
    this.name = "BlockedWorkspaceError";
  }
}

/** Raised only for an outcome whose policy is `block`.
 *
 * `pause` halts the run and can be resumed; `block` additionally marks the
 * workspace, because the state on disk is one nobody chose. Raising a block for
 * a merely unmet objective would stop every normal round. */
export function raiseBlock<S extends BlockedState>(state: S, block: Block): S {
  const parsed = Block.parse(block);
  if (!blocksWorkspace(parsed.outcome)) return state;
  return { ...state, blocks: [...state.blocks, parsed] };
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
