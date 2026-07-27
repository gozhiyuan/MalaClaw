import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
const workspaces: string[] = [];

afterEach(async () => {
  while (workspaces.length > 0) await fs.rm(workspaces.pop()!, { recursive: true, force: true });
});

describe("skill-recommended safe workflow sequence", () => {
  it("scaffolds, compiles, validates, and dry-runs without a model or shell grant", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-skill-sequence-"));
    workspaces.push(workspace);
    await fs.mkdir(path.join(workspace, "node_modules"), { recursive: true });
    // The generated authoring file uses the public SDK import exactly as a
    // user would. Link only the local checkout; this test never installs or
    // contacts a registry.
    await fs.symlink(root, path.join(workspace, "node_modules", "malaclaw"), "dir");
    const cli = path.join(root, "dist", "cli.js");
    const command = async (...args: string[]) => run(process.execPath, [cli, ...args], { cwd: workspace, env: { ...process.env, MALACLAW_BUNDLED_TEMPLATES: path.join(root, "templates") } });

    await command("scaffold", "workflow", "skill-proof", "--quiet");
    await command("compile", "skill-proof.workflow.ts", "--output", "malaclaw.yaml", "--quiet");
    await command("validate");
    await fs.writeFile(path.join(workspace, "brief.md"), "# Safe dry-run brief\n", "utf8");
    await command("flow", "run", "--runtime", "dry-run");

    const state = JSON.parse(await fs.readFile(path.join(workspace, ".malaclaw", "flow", "state.json"), "utf8"));
    expect(state.status).toBe("paused_for_approval");
    expect(state.units.plan.status).toBe("succeeded");
    expect(state.pendingApprovals).toHaveLength(1);
    const generated = await fs.readFile(path.join(workspace, "skill-proof.workflow.ts"), "utf8");
    expect(generated).not.toMatch(/api[_-]?key|secret|token|password/i);
    expect(generated).toMatch(/primary:\s*"dry-run"/);
    expect(generated).not.toMatch(/Bash/);
  });
});
