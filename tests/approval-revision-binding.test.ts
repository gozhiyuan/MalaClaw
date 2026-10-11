import { it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** An approval is of one revision. Edited after approval, the artifact is no
 * longer what was approved, and nothing downstream may proceed on it — but the
 * stop must say which approval went stale and how to redo it, and redoing it
 * must not discard work upstream of what changed. */

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const script = (name: string, body: string) => ({ cmd: process.execPath, args: ["-e",
  `const fs=require("node:fs");fs.appendFileSync(process.env.RUN_LOG,"${name}\\n");${body}`] });

it("refuses to continue on an approved outline edited after approval, then redoes only what depends on it", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-approval-binding-"));
  dirs.push(root);
  const ws = path.join(root, "ws");
  await fs.mkdir(ws);
  const log = path.join(root, "runs.log");
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), JSON.stringify({
    version: 1, project: { id: "approval-binding", attached_agents: ["eng"] },
    workflow: { ir_version: 2, stages: [
      { id: "research", owner: "eng", runtime: "script", outputs: ["research/notes.md"],
        command: script("research", `fs.mkdirSync("research",{recursive:true});fs.writeFileSync("research/notes.md","# notes\\n\\nfacts\\n")`) },
      { id: "outline", owner: "eng", runtime: "script", inputs: ["research/notes.md"], outputs: ["outline.md"],
        requires_human_approval: true,
        command: script("outline", `fs.writeFileSync("outline.md","# Outline\\n\\n1. intro\\n")`) },
      { id: "draft", owner: "eng", runtime: "script", inputs: ["outline.md"], outputs: ["chapters/a.md"],
        command: script("draft", `fs.mkdirSync("chapters",{recursive:true});fs.writeFileSync("chapters/a.md","# A\\n\\n"+fs.readFileSync("outline.md","utf8"))`) },
      { id: "publish", owner: "eng", runtime: "script", inputs: ["chapters/a.md"], outputs: ["build/paper.md"],
        requires_human_approval: true,
        command: script("publish", `fs.mkdirSync("build",{recursive:true});fs.writeFileSync("build/paper.md",fs.readFileSync("chapters/a.md","utf8"))`) },
    ] },
  }));
  const env = { ...process.env, RUN_LOG: log };
  const flow = (...args: string[]) => execFileSync(process.execPath, [cli, "flow", ...args],
    { cwd: ws, env, stdio: "pipe", timeout: 30_000 }).toString();
  const failure = (...args: string[]) => {
    try { flow(...args); return ""; } catch (e) { const r = e as { stdout?: Buffer; stderr?: Buffer }; return `${r.stdout}${r.stderr}`; }
  };
  const state = async () => JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));
  const runs = async (name: string) => (await fs.readFile(log, "utf-8").catch(() => ""))
    .split("\n").filter((line) => line === name).length;
  const approvePending = async () => {
    for (const approval of (await state()).pendingApprovals) flow("approve", approval.id);
  };

  flow("run");
  expect((await state()).status).toBe("paused_for_approval");
  await approvePending();
  flow("run");
  // Drafted from the approved outline; publish ran and awaits review of its output.
  expect((await state()).status).toBe("paused_for_approval");
  expect(await runs("draft")).toBe(1);
  expect(await runs("publish")).toBe(1);

  // Someone edits the approved outline while the run is paused.
  await fs.writeFile(path.join(ws, "outline.md"), "# Outline\n\n1. intro\n2. an unapproved section\n");
  const stopped = failure("run");
  expect(stopped).toContain("outline");
  expect(stopped).toContain("malaclaw flow reopen outline");
  // The refused run starts nothing.
  expect(await runs("draft")).toBe(1);
  expect(await runs("publish")).toBe(1);

  flow("reopen", "outline");
  flow("run");
  // The outline is reviewed again before anything builds on it.
  expect((await state()).status).toBe("paused_for_approval");
  await approvePending();
  flow("run");
  await approvePending();
  flow("run");
  expect((await state()).status).toBe("completed");
  // Upstream of the change is kept; everything that depended on it is redone.
  expect(await runs("research")).toBe(1);
  expect(await runs("outline")).toBe(2);
  expect(await runs("draft")).toBe(2);
  expect(await runs("publish")).toBe(2);
}, 60_000);
