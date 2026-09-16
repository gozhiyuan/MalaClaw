import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Stamp the compiled runtime with its identity.
 *
 * Run after `tsc`, and again by the dashboard build after it copies the
 * runtime modules. Two copies of the engine only stay safe if a reader can
 * tell whether they are the same copy.
 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [, , targetArg] = process.argv;
const distDir = path.resolve(repoRoot, targetArg ?? "dist");

const { computeRuntimeDigest, SUPPORTED_IR_VERSIONS, BUILD_INFO_FILE } =
  await import(path.join(repoRoot, "dist", "lib", "build-identity.js"));
const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf-8"));

const identity = {
  version: pkg.version,
  irVersion: Math.max(...SUPPORTED_IR_VERSIONS),
  supportedIrVersions: [...SUPPORTED_IR_VERSIONS],
  runtimeDigest: await computeRuntimeDigest(path.join(distDir, "lib")),
  builtAt: new Date().toISOString(),
};
await fs.writeFile(path.join(distDir, BUILD_INFO_FILE), `${JSON.stringify(identity, null, 2)}\n`, "utf-8");
process.stdout.write(`build-info: ${identity.version} ir v${identity.irVersion} runtime ${identity.runtimeDigest.slice(0, 12)} -> ${path.relative(repoRoot, distDir)}\n`);
