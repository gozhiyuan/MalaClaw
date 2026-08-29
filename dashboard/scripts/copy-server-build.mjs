import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const from = path.join(root, "dist", "server");
const to = path.join(root, "server");
const runtimeFrom = path.resolve(root, "..", "dist");
const runtimeTo = path.join(root, "dist");

function shouldCopy(relativePath) {
  const normalized = relativePath.split(path.sep).join("/");
  if (normalized.includes("/__tests__/") || normalized.startsWith("__tests__/")) return false;
  if (normalized.endsWith(".test.js") || normalized.endsWith(".test.d.ts")) return false;
  if (normalized.startsWith("routes/longwrite.")) return false;
  if (normalized.startsWith("extensions/longwrite/")) return false;
  return normalized.endsWith(".js") || normalized.endsWith(".d.ts");
}

async function removeGeneratedServerFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await removeGeneratedServerFiles(target);
    } else if (entry.isFile() && (entry.name.endsWith(".js") || entry.name.endsWith(".d.ts"))) {
      await fs.rm(target, { force: true });
    }
  }
}

async function copyGeneratedServerFiles(srcDir, dstDir) {
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  await fs.mkdir(dstDir, { recursive: true });
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyGeneratedServerFiles(src, dst);
    } else if (entry.isFile() && shouldCopy(path.relative(from, src))) {
      const relative = path.relative(from, src).replace(/\.(d\.ts|js)$/, "");
      // `tsc --build` does not remove outputs for deleted sources. Never copy
      // such an orphan back into the package surface.
      const source = path.join(root, "server", `${relative}.ts`);
      const sourceExists = await fs.access(source).then(() => true, () => false);
      if (sourceExists) await fs.copyFile(src, dst);
    }
  }
}

/** Dashboard server routes are compiled below dashboard/dist/server but import
 * MalaClaw runtime modules using source-relative paths. Bundle the runtime
 * modules beside that compiled server so the same imports remain valid after
 * the dashboard is built and launched through `malaclaw dashboard`. */
async function copyRuntimeModules() {
  await fs.cp(path.join(runtimeFrom, "lib"), path.join(runtimeTo, "lib"), { recursive: true, force: true });
  await fs.mkdir(path.join(runtimeTo, "commands"), { recursive: true });
  for (const suffix of [".js", ".d.ts"]) {
    const source = path.join(runtimeFrom, "commands", `flow${suffix}`);
    const destination = path.join(runtimeTo, "commands", `flow${suffix}`);
    if (await fs.access(source).then(() => true, () => false)) await fs.copyFile(source, destination);
  }
}

await removeGeneratedServerFiles(to);
await copyGeneratedServerFiles(from, to);
await copyRuntimeModules();
