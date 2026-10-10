import fs from "node:fs/promises";
const report = JSON.parse(await fs.readFile("report.json", "utf8"));
await fs.writeFile("release.md", `# ${report.topic}\n\nDeterministic artifact-wiring fixture; not research evidence.\n`);
