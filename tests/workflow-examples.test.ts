import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { loadManifest } from "../src/lib/loader.js";
import { resolveManifest } from "../src/lib/resolver.js";
import { approveAllFlow, runFlow } from "../src/lib/workflow/engine.js";
import { DryRunRuntime } from "../src/lib/workflow/runtimes/dry-run.js";

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
let workspace: string | undefined;

afterEach(async () => {
  if (workspace) await fs.rm(workspace, { recursive: true, force: true });
  workspace = undefined;
});

async function copyExample(name: string): Promise<string> {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), `malaclaw-example-${name}-`));
  await fs.cp(path.join(root, "examples", "workflows", name), workspace, { recursive: true });
  return workspace;
}

async function runThroughApproval(name: string) {
  const projectDir = await copyExample(name);
  const manifest = await loadManifest(projectDir);
  const resolved = await resolveManifest(manifest, { projectDir });
  expect(resolved.workflow).toBeDefined();

  const paused = await runFlow({ workflow: resolved.workflow!, workspaceDir: projectDir, runtime: new DryRunRuntime() });
  expect(paused.status).toBe("paused_for_approval");
  await approveAllFlow(projectDir);
  return { projectDir, state: await runFlow({ workflow: resolved.workflow!, workspaceDir: projectDir, runtime: new DryRunRuntime() }) };
}

describe("self-contained durable workflow examples", () => {
  it("runs repository-survey through its approval gate without a model", async () => {
    const { state } = await runThroughApproval("repository-survey");
    expect(state.status).toBe("completed");
  });

  it("runs reviewed-change through its approval gate and script verifier", async () => {
    const { projectDir, state } = await runThroughApproval("reviewed-change");
    expect(state.status).toBe("completed");
    expect(JSON.parse(await fs.readFile(path.join(projectDir, "reports", "verification.json"), "utf8"))).toMatchObject({ passed: true });
  });
});
