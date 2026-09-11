import { describe, it, expect } from "vitest";
import { directiveLineage } from "../src/lib/workflow/engine.js";

/** The kernel's own name for what failed, and what it must survive.
 *
 * A diagnosis produces a directive in one round and a materialization acts on
 * it in the next. Between the two, the planner regenerates the action plan and
 * the loop renames its children — `improve-r1-dispatch`, `improve-r2-dispatch`.
 * Anything derived from those two moving parts is a name that changes while the
 * thing it names does not, and a directive under a name nobody asks for is a
 * corrective step lost in silence. */

describe("directive lineage", () => {
  it("is the same name in every round of a loop", () => {
    // The dispatch stage id is renamed per round; the plan it reads is not.
    expect(directiveLineage({ plan_path: "reviews/action-plan.json" }, ["f1", "f2"]))
      .toBe(directiveLineage({ plan_path: "reviews/action-plan.json" }, ["f1", "f2"]));
  });

  it("does not depend on the order the planner happened to list findings in", () => {
    expect(directiveLineage({ plan_path: "reviews/plan.json" }, ["b", "a"]))
      .toBe(directiveLineage({ plan_path: "reviews/plan.json" }, ["a", "b"]));
  });

  it("separates dispatchers that read different plans", () => {
    // Two phases can answer for the same finding set — research repair and
    // prose repair both act on a citation defect. A shared name would let one
    // phase consume the other's directive.
    expect(directiveLineage({ plan_path: "reviews/research-action-plan.json" }, ["f1"]))
      .not.toBe(directiveLineage({ plan_path: "reviews/revision-action-plan.json" }, ["f1"]));
  });

  it("separates different objectives within one plan", () => {
    expect(directiveLineage({ plan_path: "reviews/plan.json" }, ["f1"]))
      .not.toBe(directiveLineage({ plan_path: "reviews/plan.json" }, ["f2"]));
  });
});
