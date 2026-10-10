import { afterEach, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import example from "../examples/workflows/checked-report/workflow.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function workspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "checked-example-")); roots.push(root);
  await fs.cp(path.resolve(import.meta.dirname, "../examples/workflows/checked-report/scripts"), path.join(root, "scripts"), { recursive: true });
  await fs.writeFile(path.join(root, "brief.json"), JSON.stringify({ topic: "Durable artifact composition" }));
  return root;
}
it("runs the checked example through isolation, validation, commit and downstream materialization, then resumes without repeating work", async () => {
  const root = await workspace();
  const state = await runFlow({ workflow: example.workflow, workspaceDir: root, runtime: new ScriptRuntime() });
  expect(state.status).toBe("completed");
  expect(state.units.summarize_report.status).toBe("succeeded");
  expect(state.units.publish_release.status).toBe("succeeded");
  expect(await fs.readFile(path.join(root, "release.md"), "utf8")).toContain("Durable artifact composition");
  const before = await fs.stat(path.join(root, "release.md"));
  const resumed = await runFlow({ workflow: example.workflow, workspaceDir: root, runtime: new ScriptRuntime() });
  expect(resumed.status).toBe("completed");
  expect((await fs.stat(path.join(root, "release.md"))).mtimeMs).toBe(before.mtimeMs);
});
it("rejects undeclared helper writes without committing either the output or the side effect", async () => {
  const root = await workspace();
  await fs.appendFile(path.join(root, "scripts/summarize.mjs"), '\nawait fs.writeFile("secret.txt", "undeclared");\n');
  const state = await runFlow({ workflow: example.workflow, workspaceDir: root, runtime: new ScriptRuntime() });
  expect(state.status).not.toBe("completed");
  expect(state.units.publish_release.status).not.toBe("succeeded");
  await expect(fs.access(path.join(root, "secret.txt"))).rejects.toThrow();
  await expect(fs.access(path.join(root, "report.json"))).rejects.toThrow();
});
it("rejects schema-invalid output before the publishing stage", async () => {
  const root = await workspace();
  await fs.appendFile(path.join(root, "scripts/summarize.mjs"), '\nawait fs.writeFile("report.json", "{}");\n');
  const state = await runFlow({ workflow: example.workflow, workspaceDir: root, runtime: new ScriptRuntime() });
  expect(state.status).not.toBe("completed");
  expect(state.units.publish_release.status).not.toBe("succeeded");
  await expect(fs.access(path.join(root, "report.json"))).rejects.toThrow();
});
