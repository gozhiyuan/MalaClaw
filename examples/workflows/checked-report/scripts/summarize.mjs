import fs from "node:fs/promises";
const brief = JSON.parse(await fs.readFile("brief.json", "utf8"));
if (typeof brief.topic !== "string" || !brief.topic.trim()) throw new Error("brief.topic must be nonempty");
// Deterministic wiring example, not a scientific claim or an LLM substitute.
await fs.writeFile("report.json", JSON.stringify({ version: 1, topic: brief.topic, status: "fixture" }) + "\n");
