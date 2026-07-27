import fs from "node:fs/promises";

const summaryPath = "reports/implementation-summary.md";
const summary = await fs.readFile(summaryPath, "utf8").catch(() => "");
const passed = summary.trim().length > 0;

await fs.mkdir("reports", { recursive: true });
await fs.writeFile("reports/verification.json", JSON.stringify({
  protocol: 1,
  passed,
  checks: [{ id: "implementation-summary-nonempty", passed }],
  next_step: passed
    ? "Replace this tutorial check with project-specific deterministic tests."
    : "Write a nonempty implementation summary before retrying verification.",
}, null, 2) + "\n");

if (!passed) process.exitCode = 1;
