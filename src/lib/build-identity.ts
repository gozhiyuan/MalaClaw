import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Who built this code, and is every part of it the same build?
 *
 * The dashboard server imports engine modules through a path that resolves
 * differently from source than from its own compiled output, so the build
 * copies `dist/lib` into `dashboard/dist/lib`. That copy is a second, silent
 * instance of the runtime: rebuild the CLI without rebuilding the dashboard
 * and the two disagree, with no symptom until a route deserializes state with
 * an older schema and the UI says "Could not load runs."
 *
 * Removing the copy is a larger refactor of how the dashboard resolves the
 * runtime. Making the copy *verifiable* is small, and it converts a silent
 * wrong answer into a named, actionable one — which is the part that matters
 * to somebody whose run has stopped.
 */

export const SUPPORTED_IR_VERSIONS = [2] as const;

export type BuildIdentity = {
  /** The malaclaw package version this artifact was built from. */
  version: string;
  /** IR revision this build speaks. */
  irVersion: number;
  /** Every IR revision it can still load. */
  supportedIrVersions: number[];
  /** Digest over the compiled runtime modules; the thing that actually has to match. */
  runtimeDigest: string;
  builtAt: string;
};

export const BUILD_INFO_FILE = "build-info.json";

/**
 * Where THIS copy of the runtime lives.
 *
 * Exported because the dashboard cannot work it out from its own file path:
 * `../../../dist` resolves to a different place from `dashboard/server/` than
 * from `dashboard/dist/server/`, which is precisely the ambiguity that made
 * the health endpoint compare the dashboard build against itself. Asking the
 * imported module where IT is has one answer in both layouts.
 */
export function runtimeDistDir(): string {
  // This module compiles to <dist>/lib/build-identity.js.
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function distRoot(): string {
  return runtimeDistDir();
}

/** Hash every compiled runtime module, in a stable order. */
export async function computeRuntimeDigest(libDir: string): Promise<string> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(target);
      else if (entry.isFile() && entry.name.endsWith(".js")) files.push(target);
    }
  };
  await walk(libDir);
  files.sort();
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    hash.update(path.relative(libDir, file).split(path.sep).join("/"));
    hash.update(await fs.readFile(file));
  }
  return hash.digest("hex");
}

/** Read a build identity written beside a compiled tree. */
export async function readBuildIdentity(distDir: string): Promise<BuildIdentity | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(distDir, BUILD_INFO_FILE), "utf-8")) as BuildIdentity;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The identity of the runtime the current process is executing. */
export async function currentBuildIdentity(): Promise<BuildIdentity | undefined> {
  return readBuildIdentity(distRoot());
}

export type CompatibilityProblem = {
  code: "missing_build_info" | "runtime_mismatch" | "version_mismatch" | "unsupported_ir";
  message: string;
  action: string;
};

/**
 * Compare two build identities and say what to do about any disagreement.
 *
 * `cli` is the authority: it is what `malaclaw flow run` executes. A dashboard
 * whose bundled runtime differs is reading state with code that did not write
 * it, so it must say so rather than render a plausible-looking wrong answer.
 */
export function compareBuilds(
  cli: BuildIdentity | undefined,
  dashboard: BuildIdentity | undefined,
): CompatibilityProblem[] {
  const problems: CompatibilityProblem[] = [];
  if (!cli || !dashboard) {
    problems.push({
      code: "missing_build_info",
      message: `Build identity is missing for ${!cli ? "the CLI runtime" : "the dashboard runtime"}.`,
      action: "Run `npm run build` at the repository root, then `npm run build --prefix dashboard`.",
    });
    return problems;
  }
  if (cli.version !== dashboard.version) {
    problems.push({
      code: "version_mismatch",
      message: `The dashboard was built against malaclaw ${dashboard.version}; this CLI is ${cli.version}.`,
      action: "Rebuild the dashboard: `npm run build --prefix dashboard`.",
    });
  }
  if (cli.runtimeDigest !== dashboard.runtimeDigest) {
    problems.push({
      code: "runtime_mismatch",
      message: "The dashboard is running a stale copy of the engine modules; it would read run state with code that did not write it.",
      action: "Rebuild the dashboard: `npm run build --prefix dashboard`. Until then, use `malaclaw flow status` — execution and recovery do not need the dashboard.",
    });
  }
  if (!SUPPORTED_IR_VERSIONS.includes(dashboard.irVersion as 2)) {
    problems.push({
      code: "unsupported_ir",
      message: `The dashboard speaks workflow IR v${dashboard.irVersion}; this build supports v${SUPPORTED_IR_VERSIONS.join(", v")}.`,
      action: "Rebuild the dashboard from the same checkout as the CLI.",
    });
  }
  return problems;
}
