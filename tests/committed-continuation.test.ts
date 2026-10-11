import { it, expect, afterEach, beforeAll } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Continuing an accepted attempt is not permission to dispatch another one,
 * and it is only valid for the inputs that attempt consumed. Each case is a
 * reproduction from review, run through the compiled CLI with a real kill. */

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fakeCodex = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
const dirs: string[] = [];
beforeAll(async () => { await fs.chmod(fakeCodex, 0o755); });
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const D = "a".repeat(64);
const logged = (name: string, body: string) => ({ cmd: process.execPath, args: ["-e",
  `const fs=require("node:fs");fs.appendFileSync(process.env.RUN_LOG,"${name}\\n");${body}`] });

async function project(workflow: Record<string, unknown>, files: Record<string, string> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-continuation-"));
  dirs.push(root);
  const ws = path.join(root, "ws");
  await fs.mkdir(ws);
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(ws, rel)), { recursive: true });
    await fs.writeFile(path.join(ws, rel), content);
  }
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), JSON.stringify({
    version: 1, project: { id: "continuation", attached_agents: ["eng", "ci", "writer"] }, workflow: { ir_version: 2, ...workflow } }));
  const log = path.join(root, "runs.log");
  const env = { ...process.env, RUN_LOG: log, MALACLAW_CODEX_BIN: fakeCodex, FAKE_CODEX_MODE: "ok" };
  const flow = (...args: string[]) => {
    try { return { ok: true, out: execFileSync(process.execPath, [cli, "flow", ...args], { cwd: ws, env, stdio: "pipe", timeout: 30_000 }).toString() }; }
    catch (e) { const r = e as { stdout?: Buffer; stderr?: Buffer }; return { ok: false, out: `${r.stdout}${r.stderr}` }; }
  };
  const state = async () => JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));
  const runs = async (name: string) => (await fs.readFile(log, "utf-8").catch(() => "")).split("\n").filter((l) => l === name).length;
  /** Run until the failpoint, then kill the whole process group. */
  const killAt = async (point: string, unit: string, ...args: string[]) => {
    const marker = path.join(root, `marker-${point}-${unit}`);
    const child = spawn(process.execPath, [cli, "flow", "run", ...args], { cwd: ws, detached: true, stdio: "ignore",
      env: { ...env, MALACLAW_FAILPOINT: point, MALACLAW_FAILPOINT_UNIT: unit, MALACLAW_FAILPOINT_MARKER: marker } });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      const deadline = Date.now() + 20_000;
      while (!(await fs.stat(marker).then(() => true, () => false))) {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`never reached ${point} for ${unit}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      try { process.kill(-child.pid!, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
      await exited;
    }
  };
  const recover = async () => {
    if (Object.values((await state()).units).some((u) => (u as { status: string }).status === "running")) {
      expect(flow("recover-orphan", "--yes").ok).toBe(true);
      flow("resume"); // continues the run; its outcome is judged from state
    }
  };
  return { ws, flow, state, runs, killAt, recover };
}

const settled = async (ws: string, unit: string) => {
  const journal = (await fs.readFile(path.join(ws, ".malaclaw", "attempts", `${unit}.ndjson`), "utf-8"))
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as { invocation_id: string; to: string; detail?: string });
  return { journal, last: new Map(journal.map((entry) => [entry.invocation_id, entry.to])) };
};

it("does not finish a committed attempt whose inputs changed before recovery", async () => {
  const p = await project({ stages: [{
    id: "produce", owner: "eng", kind: "mutation", runtime: "script", reads: ["input/source.txt"],
    owns: ["out/**"], writes: ["out/result.txt"], outputs: ["out/result.txt"],
    command: logged("produce", `fs.mkdirSync("out",{recursive:true});fs.writeFileSync("out/result.txt","from "+fs.readFileSync("input/source.txt","utf8"))`) }] },
  { "input/source.txt": "v1" });
  await p.killAt("applied", "produce");
  await fs.writeFile(path.join(p.ws, "input", "source.txt"), "v2");
  await p.recover();
  expect(p.flow("run").ok).toBe(true);
  expect((await p.state()).status).toBe("completed");
  // The committed v1 attempt is superseded; the accepted output describes v2.
  expect(await fs.readFile(path.join(p.ws, "out", "result.txt"), "utf-8")).toBe("from v2");
  expect(await p.runs("produce")).toBe(2);
  const { journal, last } = await settled(p.ws, "produce");
  expect([...last.values()].every((to) => to === "committed" || to === "reconciled")).toBe(true);
  expect(journal.some((e) => e.to === "reconciled" && /inputs changed/.test(e.detail ?? ""))).toBe(true);
}, 60_000);

it("finishes a committed last attempt without needing dispatch budget", async () => {
  const p = await project({ stages: [{
    id: "produce", owner: "eng", kind: "mutation", runtime: "script", retry: { max_attempts: 1 },
    owns: ["out/**"], writes: ["out/result.txt"], outputs: ["out/result.txt"],
    command: logged("produce", `fs.mkdirSync("out",{recursive:true});fs.writeFileSync("out/result.txt","v1")`) }] });
  await p.killAt("applied", "produce");
  await p.recover();
  const result = p.flow("run");
  expect(result.out).not.toContain("retry budget exhausted");
  expect((await p.state()).status).toBe("completed");
  expect(await p.runs("produce")).toBe(1);
}, 60_000);

it("judges a recovered attempt against the baseline it was dispatched from", async () => {
  // 0.4 -> 0.7 is improvement short of 0.9: the working strategy continues.
  const repair = `const v=Number(fs.readFileSync("src/v.txt","utf8"));fs.writeFileSync("src/v.txt",String(Math.round((v+0.3)*10)/10))`;
  const measure = `const v=Number(fs.readFileSync("src/v.txt","utf8"));fs.mkdirSync("reports",{recursive:true});` +
    `fs.writeFileSync("reports/m.json",JSON.stringify({version:1,measurements:[{metric:"coverage",scope_key:"",status:"measured",` +
    `value:v,evaluator:"e",evaluator_digest:"${D}",input_digest:"${"b".repeat(64)}",measurement_kind:"script"}]}))`;
  const p = await project({ stages: [
    { id: "repair", owner: "eng", kind: "mutation", runtime: "script", reads: ["src/**"], retry: { max_attempts: 3 },
      writes: ["src/v.txt"], owns: ["src/**"], outputs: ["src/v.txt"], evaluate_with: ["measure"],
      acceptance: [{ kind: "metric", metric: "coverage", scope_key: "", operator: "at_least", target: 0.9, tolerance: 1e-6, direction: "maximize" }],
      // Movement toward the target counts as progress for this working strategy.
      must_improve: [{ metric: "coverage", min_absolute_delta: 0.1, max_attempts: 3 }],
      command: logged("repair", repair) },
    { id: "measure", owner: "ci", kind: "measurement", runtime: "script", reads: ["src/**"],
      writes_observations: ["coverage"], outputs: ["reports/m.json"], command: logged("measure", measure) },
  ] }, { "src/v.txt": "0.4" });
  await p.killAt("applied", "repair");
  await p.recover();
  p.flow("run");
  const final = await p.state();
  expect(final.blocks.filter((b: { cleared_at?: string }) => !b.cleared_at)).toEqual([]);
  expect(final.status).toBe("completed");
  expect(final.units.repair.contractOutcome).toBe("accepted");
  expect(await fs.readFile(path.join(p.ws, "src", "v.txt"), "utf-8")).toBe("1");
  expect(await p.runs("repair")).toBe(2);
}, 60_000);

it("keeps reported usage across an interruption after commit and enforces the limit with it", async () => {
  const p = await project({
    run_limits: { max_recorded_tokens: 100 },
    stages: [
      { id: "draft", owner: "writer", kind: "mutation", instructions: ["Draft out/a.md."],
        owns: ["out/**"], writes: ["out/a.md"], outputs: ["out/a.md"] },
      { id: "after", owner: "eng", runtime: "script", outputs: ["after.txt"],
        command: logged("after", `fs.writeFileSync("after.txt","x")`) },
    ] });
  await p.killAt("applied", "draft", "--runtime", "codex");
  await p.recover();
  p.flow("run", "--runtime", "codex");
  const s = await p.state();
  // The worker reported 120 tokens before the kill; they are not lost.
  expect(s.telemetry.recordedTokens).toBe(120);
  // Its usage is known, so it is not also counted as an unknown attempt.
  expect(s.telemetry.unmeteredAttempts.filter((e: { unit_key: string }) => e.unit_key === "draft")).toEqual([]);
  // And the limit those tokens exceed stops further work, accepted work
  // included, since finishing it may itself spend (model measurements).
  expect(await p.runs("after")).toBe(0);
  expect(s.units.draft.status).not.toBe("failed");
  await expect(fs.stat(path.join(p.ws, "reports", "run-limits-blocker.md"))).resolves.toBeTruthy();
}, 60_000);

it("resolves reopen epochs by owning stage, not by the first matching prefix", async () => {
  const effect = (id: string) => ({ id, owner: "eng", kind: "mutation", runtime: "script",
    owns: [`${id}/**`], writes: [`${id}/out.txt`], outputs: [`${id}/out.txt`],
    command: logged(id, `fs.mkdirSync("${id}",{recursive:true});fs.writeFileSync("${id}/out.txt","x")`) });
  const p = await project({ stages: [effect("foo"), effect("foo-bar")] });
  expect(p.flow("run").ok).toBe(true);
  expect(p.flow("reopen", "foo").ok).toBe(true);
  expect(p.flow("run").ok).toBe(true);
  expect(p.flow("reopen", "foo-bar").ok).toBe(true);
  const result = p.flow("run");
  expect(result.out).not.toContain("already attempted");
  expect((await p.state()).status).toBe("completed");
  expect(await p.runs("foo-bar")).toBe(3);
}, 60_000);
