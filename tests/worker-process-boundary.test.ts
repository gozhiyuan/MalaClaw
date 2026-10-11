import { it, expect, afterEach, beforeAll } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The Codex adapter against a real executable, driven by the public CLI.
 *
 * Unit tests of the adapter parse strings; this proves what crosses the process
 * boundary: usage that is reported is counted, usage that is not is recorded as
 * unknown, and a timed-out or cancelled worker is gone, together with what it
 * started, even when both ignore SIGTERM. */

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fakeCodex = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
const dirs: string[] = [];
beforeAll(async () => { await fs.chmod(fakeCodex, 0o755); });
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function workspace(extra: Record<string, unknown> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-worker-boundary-"));
  dirs.push(root);
  const ws = path.join(root, "ws");
  await fs.mkdir(ws);
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), JSON.stringify({
    version: 1, project: { id: "worker-boundary", attached_agents: ["writer"] },
    workflow: { ir_version: 2, ...extra, stages: [
      { id: "draft", owner: "writer", instructions: ["Draft out/a.md."], outputs: ["out/a.md"], retry: { max_attempts: 1 } },
    ] },
  }));
  return { ws, pids: path.join(root, "pids.json") };
}

const env = (mode: string, pids = "") => ({ ...process.env, MALACLAW_CODEX_BIN: fakeCodex, FAKE_CODEX_MODE: mode, FAKE_CODEX_PIDS: pids });
const run = (ws: string, mode: string, ...args: string[]) => {
  try {
    return { ok: true, out: execFileSync(process.execPath, [cli, "flow", ...args], { cwd: ws, env: env(mode), stdio: "pipe", timeout: 60_000 }).toString() };
  } catch (e) { const r = e as { stdout?: Buffer; stderr?: Buffer }; return { ok: false, out: `${r.stdout}${r.stderr}` }; }
};
const state = async (ws: string) => JSON.parse(await fs.readFile(path.join(ws, ".malaclaw", "flow", "state.json"), "utf-8"));

it("counts usage the worker reports", async () => {
  const { ws } = await workspace();
  run(ws, "ok", "run", "--runtime", "codex");
  const s = await state(ws);
  expect(s.status).toBe("completed");
  expect(s.telemetry.recordedTokens).toBe(120);
  expect(s.telemetry.unmeteredAttempts).toEqual([]);
});

it("records a malformed response with no usage as unknown spend, not zero", async () => {
  const { ws } = await workspace();
  run(ws, "malformed", "run", "--runtime", "codex");
  const s = await state(ws);
  // The artifact is valid, so the unit may succeed; what it cost is unknown.
  expect(s.status).toBe("completed");
  expect(s.telemetry.recordedTokens).toBe(0);
  expect(s.telemetry.unmeteredAttempts).toEqual([
    expect.objectContaining({ unit_key: "draft", reason: "usage_not_reported", outcome: "success" }),
  ]);
  expect(run(ws, "malformed", "status").out).toContain("1 attempt(s) with unknown usage (draft)");
});

it.skipIf(process.platform === "win32")("kills a timed-out worker and its descendants, even when they ignore SIGTERM", async () => {
  const { ws, pids } = await workspace({ run_limits: { max_unit_minutes: 0.02 } });
  // The run fails, which is the point: it must fail by timeout, promptly.
  expect(() => execFileSync(process.execPath, [cli, "flow", "run", "--runtime", "codex"],
    { cwd: ws, env: env("hang", pids), stdio: "pipe", timeout: 60_000 })).toThrow();
  const s = await state(ws);
  expect(s.units.draft.lastOutcome).toBe("timeout");
  expect(s.status).toBe("failed");
  for (const pid of JSON.parse(await fs.readFile(pids, "utf-8")) as number[]) expect(alive(pid)).toBe(false);
  expect(s.telemetry.unmeteredAttempts).toEqual([
    expect.objectContaining({ unit_key: "draft", reason: "usage_not_reported", outcome: "timeout" }),
  ]);
}, 60_000);

it.skipIf(process.platform === "win32")("cancels a running worker through the public command and resumes cleanly", async () => {
  const { ws, pids } = await workspace();
  const child = spawn(process.execPath, [cli, "flow", "run", "--runtime", "codex"],
    { cwd: ws, env: env("hang", pids), stdio: "ignore" });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const deadline = Date.now() + 20_000;
  while (!(await fs.stat(pids).then(() => true, () => false))) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error("worker never started");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(run(ws, "hang", "cancel", "--yes").ok).toBe(true);
  await exited;
  for (const pid of JSON.parse(await fs.readFile(pids, "utf-8")) as number[]) expect(alive(pid)).toBe(false);
  const cancelled = await state(ws);
  expect(cancelled.status).toBe("cancelled");
  // Cancellation is not a failure of the work: it stays runnable.
  expect(cancelled.units.draft.status).not.toBe("failed");
  await expect(fs.readdir(path.join(ws, ".malaclaw", "leases")).catch(() => [])).resolves.toEqual([]);

  run(ws, "ok", "resume");
  run(ws, "ok", "run", "--runtime", "codex");
  const finished = await state(ws);
  expect(finished.status).toBe("completed");
  expect(finished.telemetry.recordedTokens).toBe(120);
}, 60_000);
