import { describe, expect, it } from "vitest";
import { resolveManifest } from "../src/lib/resolver.js";

describe("resolveManifest", () => {
  it("validates owners declared by the project without provisioning a catalog", async () => {
    const result = await resolveManifest({
      version: 1,
      project: { id: "local", attached_agents: ["planner"] },
      workflow: { ir_version: 2, stages: [{ id: "plan", owner: "planner", outputs: ["plan.md"] }] },
    });
    expect(result.project.id).toBe("local");
    expect(result.workflow?.stages[0].id).toBe("plan");
  });

  it("rejects an undeclared owner", async () => {
    await expect(resolveManifest({
      version: 1,
      project: { attached_agents: ["planner"] },
      workflow: { ir_version: 2, stages: [{ id: "plan", owner: "ghost" }] },
    })).rejects.toThrow(/ghost/);
  });
});
