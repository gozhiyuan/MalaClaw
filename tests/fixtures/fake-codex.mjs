#!/usr/bin/env node
// A deterministic stand-in for the `codex` CLI at the process boundary.
// FAKE_CODEX_MODE selects behaviour; FAKE_CODEX_PIDS records the worker and a
// grandchild so a test can prove both were killed.
import fs from "node:fs";
import { spawn } from "node:child_process";

if (process.argv.includes("--version")) {
  process.stdout.write("fake-codex 0.0.0\n");
  process.exit(0);
}
const mode = process.env.FAKE_CODEX_MODE ?? "ok";
// Drain the prompt like the real CLI, which reads instructions from stdin.
process.stdin.resume();
process.stdin.on("data", () => {});

const produce = () => {
  fs.mkdirSync("out", { recursive: true });
  fs.writeFileSync("out/a.md", "# Drafted\n\nA paragraph of real content.\n");
};

if (mode === "ok") {
  produce();
  process.stdout.write(`${JSON.stringify({ type: "thread.started" })}\n`);
  process.stdout.write(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } })}\n`);
  process.exit(0);
} else if (mode === "malformed") {
  produce();
  // Truncated, non-JSON output with no usage envelope, and a clean exit.
  process.stdout.write("{\"type\":\"turn.compl");
  process.exit(0);
} else if (mode === "ratelimit-then-hang") {
  // First call reports usage and is rate-limited; the retry hangs until killed.
  const count = Number((() => { try { return fs.readFileSync(process.env.FAKE_CODEX_COUNT, "utf8"); } catch { return "0"; } })()) + 1;
  fs.writeFileSync(process.env.FAKE_CODEX_COUNT, String(count));
  if (count === 1) {
    process.stdout.write(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 40, output_tokens: 10 } })}\n`);
    process.stdout.write("Error: rate limit exceeded (429)\n");
    process.exit(1);
  }
  process.on("SIGTERM", () => {});
  fs.writeFileSync(process.env.FAKE_CODEX_PIDS, JSON.stringify([process.pid]));
  setInterval(() => {}, 1000);
} else if (mode === "hang") {
  // Both the worker and its descendant ignore SIGTERM: only an escalated,
  // group-wide kill stops them.
  process.on("SIGTERM", () => {});
  const grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
  fs.writeFileSync(process.env.FAKE_CODEX_PIDS, JSON.stringify([process.pid, grandchild.pid]));
  setInterval(() => {}, 1000);
} else {
  process.stderr.write(`unknown FAKE_CODEX_MODE ${mode}\n`);
  process.exit(2);
}
