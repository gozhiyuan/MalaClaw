import { describe, expect, it } from "vitest";
import { buildGraphModel } from "./graph-model";
describe("run graph model", () => {
  it("groups loop and foreach instances without hiding historical state", () => {
    const graph = buildGraphModel([{ id: "quality-r2-review", status: "running", attempts: 2 }, { id: "draft.item-1", status: "succeeded", attempts: 1 }, { id: "old", status: "skipped", attempts: 0 }]);
    expect(graph).toEqual(expect.arrayContaining([expect.objectContaining({ id: "quality-r2-review", group: "quality" }), expect.objectContaining({ id: "draft.item-1", group: "draft" }), expect.objectContaining({ id: "old", historical: true })]));
  });
});
