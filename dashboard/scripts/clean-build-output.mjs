import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";

/**
 * Remove compiled output that `tsc -p tsconfig.server.json` emits *beside* its
 * sources.
 *
 * Node resolves `import "../services/artifact-reader.js"` to a real sibling
 * `.js` file when one exists, so a stale build silently shadows the TypeScript
 * the test suite is meant to exercise — a green run that proves nothing about
 * the current source. Running this before tests makes that impossible.
 */
const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const roots = ["server", "src"];
const suffixes = [".js", ".d.ts", ".js.map", ".d.ts.map"];
// Real sources, not build output.
const keep = new Set([path.join(root, "src", "extensions", "generated.tsx")]);

let removed = 0;
async function sweep(dir) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      await sweep(target);
      continue;
    }
    if (keep.has(target)) continue;
    if (!suffixes.some((suffix) => entry.name.endsWith(suffix))) continue;
    // Only delete when the TypeScript source it was built from is still present.
    const base = target.replace(/\.(d\.ts|js)(\.map)?$/, "");
    const hasSource = await Promise.all([`${base}.ts`, `${base}.tsx`].map((candidate) => fs.access(candidate).then(() => true, () => false)));
    if (!hasSource.some(Boolean)) continue;
    await fs.rm(target, { force: true });
    removed += 1;
  }
}

await Promise.all(roots.map((dir) => sweep(path.join(root, dir))));
if (removed > 0) console.log(`cleaned ${removed} stale compiled file(s) shadowing TypeScript sources`);
