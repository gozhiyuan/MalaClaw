import path from "node:path";
import { fileURLToPath } from "node:url";

export async function runDashboard(opts: { port?: number; host?: string; authToken?: string; projectDir?: string }): Promise<void> {
  const port = opts.port ?? 3456;
  const host = opts.host ?? "127.0.0.1";

  // The dashboard has its own TypeScript build, so the CLI must load its
  // compiled server entry rather than the source-only dashboard/server tree.
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const dashboardDist = path.resolve(__dirname, "../../dashboard/dist");
  const serverPath = path.join(dashboardDist, "server", "index.js");

  // That compiled server imports its OWN copy of the engine modules. Say so
  // before binding a port, rather than letting a stale copy quietly answer
  // questions about runs this CLI wrote. Deliberately a warning, not a
  // refusal: the page has to load for anyone to read the explanation, and
  // /api/health carries the same finding in machine-readable form.
  const { compareBuilds, currentBuildIdentity, readBuildIdentity } = await import("../lib/build-identity.js");
  // Resolved HERE, in the CLI's own runtime. The dashboard cannot compute
  // this for itself: inside its compiled output every module resolves to the
  // bundled copy of the engine, so a comparison made there is the dashboard
  // build against itself and reports agreement no matter how stale it is.
  const cliBuildIdentity = await currentBuildIdentity();
  const problems = compareBuilds(cliBuildIdentity, await readBuildIdentity(dashboardDist));
  for (const problem of problems) {
    console.warn(`! dashboard ${problem.code}: ${problem.message}`);
    console.warn(`  ${problem.action}`);
  }

  let mod: { createServer: (opts: { port: number; host: string; authToken?: string; projectDir?: string; cliBuildIdentity?: unknown }) => Promise<unknown> };
  try {
    mod = await import(serverPath) as typeof mod;
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new Error(
      `The dashboard server build could not be loaded from ${serverPath}: ${detail}\n`
      + "Build it with `npm run build --prefix dashboard`. The dashboard is optional — "
      + "`malaclaw flow run`, `flow status`, `flow diagnose`, `flow retry` and `flow resume` all work without it.",
    );
  }
  console.log(`Dashboard listening on http://${host}:${port} (loopback only unless --host was given)`);
  await mod.createServer({
    port, host, authToken: opts.authToken,
    projectDir: opts.projectDir ?? process.cwd(),
    cliBuildIdentity,
  });
}

export async function runDashboardExtensionsList(): Promise<void> {
  const { resolveDashboardExtensionSpecs, dashboardConfigPath } = await import("../lib/dashboard-extensions.js");
  const specs = await resolveDashboardExtensionSpecs();
  console.log(`# Dashboard server extensions\n`);
  console.log(`Config file: ${dashboardConfigPath()}`);
  console.log(`Env var:     MALACLAW_DASHBOARD_SERVER_EXTENSIONS\n`);
  if (specs.length === 0) {
    console.log("No extensions configured.");
    console.log("Add one to the config file:\n");
    console.log("  dashboard:\n    server_extensions:\n      - /path/to/extension/dist/server/index.js");
    return;
  }
  for (const entry of specs) {
    console.log(`- [${entry.source}] ${entry.spec}`);
  }
  console.log("\nNote: extensions are trusted local code running inside the dashboard process.");
}

export async function runDashboardExtensionsDoctor(): Promise<void> {
  const { resolveDashboardExtensionSpecs, diagnoseDashboardExtension } = await import("../lib/dashboard-extensions.js");
  const specs = await resolveDashboardExtensionSpecs();
  if (specs.length === 0) {
    console.log("No extensions configured. Run: malaclaw dashboard-extensions list");
    return;
  }
  let failures = 0;
  for (const entry of specs) {
    const diagnosis = await diagnoseDashboardExtension(entry);
    if (diagnosis.ok) {
      console.log(`✓ ${entry.spec} (id: ${diagnosis.id})`);
    } else {
      failures += 1;
      console.log(`✗ ${entry.spec}`);
      for (const problem of diagnosis.problems) console.log(`    ${problem}`);
    }
  }
  if (failures > 0) process.exitCode = 1;
}
