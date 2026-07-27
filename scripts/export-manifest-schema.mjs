#!/usr/bin/env node
/**
 * Thin CLI wrapper around src/lib/schema-export.ts (compiled to dist/).
 *
 * The generation config lives in TypeScript so tests can import exactly the
 * same builder rather than reimplementing its options here and drifting.
 *
 * Usage:
 *   node scripts/export-manifest-schema.mjs           # write schemas/
 *   node scripts/export-manifest-schema.mjs --check   # verify they are current
 *
 * Requires `npm run build` first.
 */
import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";
import { SCHEMA_TARGETS, serializeJsonSchema } from "../dist/lib/schema-export.js";

const repoRoot = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const schemasDir = path.join(repoRoot, "schemas");
const check = process.argv.includes("--check");

await fs.mkdir(schemasDir, { recursive: true });

const stale = [];
for (const target of SCHEMA_TARGETS) {
  const expected = serializeJsonSchema(target);
  const outputPath = path.join(schemasDir, target.file);

  if (check) {
    let existing = null;
    try {
      existing = await fs.readFile(outputPath, "utf-8");
    } catch {
      /* missing counts as stale */
    }
    if (existing !== expected) stale.push(target.file);
    continue;
  }

  await fs.writeFile(outputPath, expected, "utf-8");
  console.log(`wrote schemas/${target.file}`);
}

if (check) {
  if (stale.length > 0) {
    console.error(
      `Exported JSON Schema is out of date: ${stale.join(", ")}\n` +
      "Run `npm run schema:export` and commit the result.",
    );
    process.exit(1);
  }
  console.log("Exported JSON Schema is up to date.");
}
