import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow } from "../src/lib/workflow/engine.js";
import { DryRunRuntime } from "../src/lib/workflow/runtimes/dry-run.js";
import { readEvents } from "../src/lib/workflow/state.js";

const tempDirs: string[] = [];
async function makeWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-runtime-selection-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

/** Which runtime actually ran each unit, read from the durable event log
 *  rather than from the caller's intent. */
async function runtimesUsed(ws: string): Promise<Record<string, string>> {
  const used: Record<string, string> = {};
  for (const event of await readEvents(ws)) {
    const record = event as { type?: string; key?: string; runtime?: string };
    if (record.type === "unit_attempt_finished" && record.key && record.runtime) {
      used[record.key] = record.runtime;
    }
  }
  return used;
}

/** A script stage that proves it really executed by writing its own marker,
 *  plus an unpinned stage and a stage pinned to an agent-shaped runtime. */
async function writeWorkspace(ws: string, policyPrimary?: string): Promise<WorkflowDef> {
  await fs.writeFile(
    path.join(ws, "mark.mjs"),
    'import fs from "node:fs";\nfs.mkdirSync("reports", { recursive: true });\nfs.writeFileSync("reports/script.json", JSON.stringify({ by: "real-script" }));\n',
    "utf-8",
  );
  return WorkflowDef.parse({
    ir_version: 2,
    ...(policyPrimary ? { runtime_policy: { primary: policyPrimary } } : {}),
    external_inputs: ["mark.mjs"],
    stages: [
      {
        id: "pinned_script",
        owner: "engineer",
        runtime: "script",
        command: { cmd: process.execPath, args: ["mark.mjs"] },
        outputs: ["reports/script.json"],
      },
      { id: "unpinned", owner: "engineer", outputs: ["reports/unpinned.json"] },
    ],
  });
}

describe("runtime selection", () => {
  it("lets an explicit --runtime outrank runtime_policy.primary", async () => {
    const ws = await makeWorkspace();
    // The manifest defaults to dry-run; the operator asks for script on this
    // invocation. A flag typed now is newer intent than a file default, so the
    // unpinned stage must follow the flag.
    const workflow = await writeWorkspace(ws, "dry-run");
    await runFlow({
      workflow,
      workspaceDir: ws,
      runtime: new DryRunRuntime(),
      explicitRuntimeId: "script",
      backoffMs: 0,
    });
    expect((await runtimesUsed(ws)).unpinned).toBe("script");
  });

  it("falls back to runtime_policy.primary when no flag is given", async () => {
    const ws = await makeWorkspace();
    const workflow = await writeWorkspace(ws, "dry-run");
    await runFlow({ workflow, workspaceDir: ws, runtime: new DryRunRuntime(), backoffMs: 0 });
    expect((await runtimesUsed(ws)).unpinned).toBe("dry-run");
  });

  it("never lets a flag or policy override a stage's own runtime pin", async () => {
    const ws = await makeWorkspace();
    const workflow = await writeWorkspace(ws, "dry-run");
    await runFlow({
      workflow,
      workspaceDir: ws,
      runtime: new DryRunRuntime(),
      explicitRuntimeId: "dry-run",
      backoffMs: 0,
    });
    // The pin is a contract: a deterministic verifier must not become a model
    // because someone passed a flag.
    expect((await runtimesUsed(ws)).pinned_script).toBe("script");
  });

  describe("--simulate", () => {
    it("stands in for pinned agent runtimes while script stages really execute", async () => {
      const ws = await makeWorkspace();
      const workflow = WorkflowDef.parse({
        ir_version: 2,
        external_inputs: ["mark.mjs"],
        stages: [
          {
            id: "agent",
            owner: "engineer",
            // Pinned to a runtime that would spend money and is not even
            // installed in CI. Simulation must not require it to exist.
            runtime: "claude-code",
            outputs: ["reports/agent.json"],
          },
          {
            id: "verifier",
            owner: "engineer",
            runtime: "script",
            command: { cmd: process.execPath, args: ["mark.mjs"] },
            outputs: ["reports/script.json"],
          },
        ],
      });
      await fs.writeFile(
        path.join(ws, "mark.mjs"),
        'import fs from "node:fs";\nfs.mkdirSync("reports", { recursive: true });\nfs.writeFileSync("reports/script.json", JSON.stringify({ by: "real-script" }));\n',
        "utf-8",
      );

      const state = await runFlow({
        workflow,
        workspaceDir: ws,
        runtime: new DryRunRuntime(),
        simulate: true,
        backoffMs: 0,
      });

      const used = await runtimesUsed(ws);
      expect(used.agent).toBe("dry-run");
      expect(used.verifier).toBe("script");
      expect(state.status).toBe("completed");
      // The script really ran: dry-run would have written its own placeholder.
      const produced = JSON.parse(await fs.readFile(path.join(ws, "reports/script.json"), "utf-8"));
      expect(produced).toEqual({ by: "real-script" });
    });

    it("only ever downgrades — a rehearsal cannot start spending", async () => {
      const ws = await makeWorkspace();
      // Even with the operator naming an expensive runtime, simulation wins:
      // --simulate is the stronger, safer statement of intent.
      const workflow = await writeWorkspace(ws);
      await runFlow({
        workflow,
        workspaceDir: ws,
        runtime: new DryRunRuntime(),
        explicitRuntimeId: "codex",
        simulate: true,
        backoffMs: 0,
      });
      const used = await runtimesUsed(ws);
      expect(used.unpinned).toBe("dry-run");
      expect(used.pinned_script).toBe("script");
    });

    it("records zero provider usage for a fully simulated run", async () => {
      const ws = await makeWorkspace();
      const workflow = await writeWorkspace(ws, "codex");
      const state = await runFlow({
        workflow,
        workspaceDir: ws,
        runtime: new DryRunRuntime(),
        simulate: true,
        backoffMs: 0,
      });
      expect(state.status).toBe("completed");
      const spent = Object.values(state.units).reduce(
        (total, unit) => total + ((unit as { usage?: { total_tokens?: number } }).usage?.total_tokens ?? 0),
        0,
      );
      expect(spent).toBe(0);
    });
  });
});
