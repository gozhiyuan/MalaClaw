import path from "node:path";
import type { FastifyPluginAsync } from "fastify";
import {
  compareBuilds,
  readBuildIdentity,
  runtimeDistDir,
  SUPPORTED_IR_VERSIONS,
  type BuildIdentity,
} from "../../../dist/lib/build-identity.js";

/**
 * What this dashboard is, and whether it agrees with the CLI beside it.
 *
 * The dashboard bundles its own copy of the engine modules. When that copy is
 * stale it does not crash — it deserializes run state with code that did not
 * write it and produces a plausible wrong answer, or an unexplained "Could
 * not load runs". This endpoint is where that becomes a named problem with a
 * command attached.
 *
 * Resolving the CLI identity is the whole difficulty. `currentBuildIdentity()`
 * locates the build stamp relative to the module that calls it, and in the
 * compiled dashboard THIS file imports the copied runtime — so both sides of
 * the comparison read `dashboard/dist/build-info.json` and every mismatch
 * reported agreement. The CLI identity therefore has to come from outside
 * this module: injected by the host that launched us, or failing that read
 * from the sibling CLI build. If neither is available we say so rather than
 * comparing the dashboard against itself and calling it healthy.
 */

/** Set by `malaclaw dashboard`, which knows its own runtime. */
let injectedCliIdentity: BuildIdentity | undefined;
let cliIdentityInjected = false;

export function setCliBuildIdentity(identity: BuildIdentity | undefined): void {
  injectedCliIdentity = identity;
  cliIdentityInjected = true;
}

/** Test seam: forget an injected identity. */
export function resetCliBuildIdentity(): void {
  injectedCliIdentity = undefined;
  cliIdentityInjected = false;
}

/**
 * The dist directory this module's engine import ACTUALLY resolved to.
 *
 * Deriving it from this file's own `import.meta.url` was wrong in exactly
 * the way this endpoint exists to catch: `../../..` names a different
 * directory from `dashboard/server/routes/` than from
 * `dashboard/dist/server/routes/`, so the source and compiled layouts
 * disagree about where the runtime is. Asking the imported runtime module
 * where IT lives has one answer in both: the copied runtime when compiled,
 * the CLI's own when running from source.
 */
function bundledDistDir(): string {
  return runtimeDistDir();
}

/**
 * The CLI package's own dist.
 *
 * When compiled, the bundled runtime lives at `<repo>/dashboard/dist` and the
 * CLI's at `<repo>/dist`. When running from source they are the same
 * directory — there is only one runtime in dev — and saying so is more
 * honest than inventing a second path that does not exist.
 */
function siblingCliDistDir(): string {
  const bundled = bundledDistDir();
  return path.basename(path.dirname(bundled)) === "dashboard"
    ? path.resolve(bundled, "..", "..", "dist")
    : bundled;
}

async function resolveCliIdentity(): Promise<BuildIdentity | undefined> {
  if (cliIdentityInjected) return injectedCliIdentity;
  return readBuildIdentity(siblingCliDistDir());
}

const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/health", async () => {
    const [dashboard, cli] = await Promise.all([
      readBuildIdentity(bundledDistDir()),
      resolveCliIdentity(),
    ]);
    const problems = compareBuilds(cli, dashboard);
    return {
      ok: problems.length === 0,
      supportedIrVersions: [...SUPPORTED_IR_VERSIONS],
      cli: cli ?? null,
      dashboard: dashboard ?? null,
      /** Where the CLI identity came from, so a reader can tell whether the
       *  comparison was against a real second build. */
      cliIdentitySource: cliIdentityInjected ? "host" : "sibling_dist",
      problems,
    };
  });
};
export default routes;
