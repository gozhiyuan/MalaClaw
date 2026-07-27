#!/usr/bin/env node
/**
 * Deterministic fixture script for the evidence-audit reference module.
 *
 * Reads chapter markdown, extracts `[[source-id]]` citation markers, and writes
 * one JSONL row per citation. Intentionally trivial: the point of the example
 * is the MODULE and workflow wiring, not citation science.
 *
 * Contract (the module-protocol shape):
 *   MALACLAW_WORKSPACE  workspace root
 *   argv[2]             chapters glob directory (default: chapters)
 *   argv[3]             output ledger path (default: evidence/citation-ledger.jsonl)
 */
import fs from "node:fs/promises";
import path from "node:path";

const workspace = process.env.MALACLAW_WORKSPACE ?? process.cwd();
const chaptersDir = path.resolve(workspace, process.argv[2] ?? "chapters");
const outputPath = path.resolve(workspace, process.argv[3] ?? "evidence/citation-ledger.jsonl");

const CITATION = /\[\[([a-z0-9][a-z0-9-]*)\]\]/g;

async function chapterFiles() {
  try {
    const entries = await fs.readdir(chaptersDir);
    return entries.filter((name) => name.endsWith(".md")).sort();
  } catch {
    return [];
  }
}

const rows = [];
for (const file of await chapterFiles()) {
  const text = await fs.readFile(path.join(chaptersDir, file), "utf-8");
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    for (const match of lines[index].matchAll(CITATION)) {
      rows.push({
        chapter: path.basename(file, ".md"),
        source_id: match[1],
        // An "exact locator" here is just chapter + line; a real implementation
        // would carry a page/section anchor into the source document.
        locator: `${path.basename(file)}:${index + 1}`,
      });
    }
  }
}

await fs.mkdir(path.dirname(outputPath), { recursive: true });
await fs.writeFile(outputPath, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), "utf-8");
console.log(`build-ledger: ${rows.length} citation(s) from ${chaptersDir}`);
