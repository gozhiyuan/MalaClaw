import type { StageObject } from "./types.js";

export type StageGroup = StageObject | readonly StageObject[];

/**
 * Flatten stage groups into one ordered stage list.
 *
 * ```typescript
 * const stages = composeWorkflow(
 *   baseResearch(mode),
 *   useModule(citationAudit, { config }),
 *   publicationWorkflow(config),
 * );
 * ```
 *
 * Duplicate ids are reported here rather than by the schema's duplicate-stage
 * check, because at this level we can say WHICH composed group reintroduced the
 * id — the schema error only says the workflow has a duplicate.
 */
export function composeWorkflow(...groups: StageGroup[]): StageObject[] {
  const stages: StageObject[] = [];
  const seen = new Set<string>();

  for (const group of groups) {
    const members = Array.isArray(group) ? group : [group as StageObject];
    for (const stage of members) {
      const id = stage.id;
      if (typeof id !== "string" || id.length === 0) {
        throw new Error("composeWorkflow received a stage without an id.");
      }
      if (seen.has(id)) {
        throw new Error(
          `composeWorkflow produced duplicate stage id "${id}". ` +
          "Give one of the composed modules a distinct instance name via " +
          "useModule(module, { as: \"…\" }).",
        );
      }
      seen.add(id);
      stages.push(stage);
    }
  }

  return stages;
}
