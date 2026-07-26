#!/usr/bin/env node
import { Command } from "commander";
import { createRequire } from "node:module";

const packageVersion = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

const program = new Command();

program
  .name("malaclaw")
  .description("Runtime-agnostic agent team templates and installer")
  .version(packageVersion);

// ── init ─────────────────────────────────────────────────────────────────────

program
  .command("init")
  .description("Interactive wizard to create malaclaw.yaml")
  .action(async () => {
    const { runInit } = await import("./commands/init.js");
    await runInit();
  });

// ── list ─────────────────────────────────────────────────────────────────────

program
  .command("list")
  .description("List available packs, agents, teams, or skills")
  .option("--agents", "List agent templates")
  .option("--teams", "List team templates")
  .option("--skills", "List skill templates")
  .option("--packs", "List pack definitions")
  .option("--starters", "List starter definitions")
  .action(async (opts) => {
    const { listAll, listAgents, listTeams, listSkills, listPacks } = await import(
      "./commands/list.js"
    );
    const { starterList } = await import("./commands/starter.js");
    if (opts.agents) return listAgents();
    if (opts.teams) return listTeams();
    if (opts.skills) return listSkills();
    if (opts.packs) return listPacks();
    if (opts.starters) return starterList();
    return listAll();
  });

// ── install ───────────────────────────────────────────────────────────────────

program
  .command("install")
  .description("Install packs from malaclaw.yaml (or --pack for a one-shot install)")
  .option("--dry-run", "Preview changes without applying them")
  .option("--force", "Overwrite existing workspace files")
  .option("--pack <id>", "Install a specific pack without a manifest")
  .action(async (opts) => {
    const { runInstall } = await import("./commands/install.js");
    await runInstall({
      dryRun: opts.dryRun,
      force: opts.force,
      pack: opts.pack,
    });
  });

// ── uninstall ─────────────────────────────────────────────────────────────────

program
  .command("uninstall")
  .description("Uninstall installed packs")
  .option("--pack <id>", "Uninstall a specific pack")
  .option("--all", "Uninstall all installed packs")
  .action(async (opts) => {
    const { removeStoreGuidance } = await import("./lib/adapters/openclaw.js");
    const { getProvisioner } = await import("./lib/adapters/registry.js");
    const { loadLockfile, loadManifest } = await import("./lib/loader.js");
    const { resolveStoreWorkspacesRoot } = await import("./lib/paths.js");
    const { projectMetaFromLockfile } = await import("./lib/project-meta.js");
    const { removeRuntimeProject } = await import("./lib/runtime.js");
    const path = await import("node:path");

    const lockfile = await loadLockfile();
    if (!lockfile) {
      console.log("Nothing to uninstall (no lockfile found).");
      return;
    }

    // Detect runtime from manifest (fall back to openclaw)
    let runtime: "openclaw" | "claude-code" | "codex" | "clawteam" = "openclaw";
    try {
      const manifest = await loadManifest();
      runtime = manifest.runtime ?? "openclaw";
    } catch { /* no manifest, default to openclaw */ }
    const provisioner = getProvisioner(runtime);

    const packs = lockfile.packs ?? [];
    const project = projectMetaFromLockfile(lockfile);
    const deriveTeamId = (pack: typeof packs[number]): string => {
      if (pack.team_id) return pack.team_id;
      const firstAgentWorkspace = pack.agents[0]?.workspace;
      if (firstAgentWorkspace) {
        return path.basename(path.dirname(firstAgentWorkspace));
      }
      return pack.id.includes("__") ? pack.id.split("__").slice(1).join("__") : pack.id;
    };
    const deriveSourcePackId = (pack: typeof packs[number]): string => {
      if (pack.source_id) return pack.source_id;
      const teamId = deriveTeamId(pack);
      const suffix = `__${teamId}`;
      if (pack.id.endsWith(suffix)) {
        return pack.id.slice(0, -suffix.length);
      }
      return pack.id.includes("__") ? pack.id.split("__")[0] : pack.id;
    };
    const toRemove = opts.all
      ? packs
      : packs.filter((p) => p.id === opts.pack || deriveSourcePackId(p) === opts.pack);

    if (toRemove.length === 0) {
      console.log(opts.pack ? `Pack "${opts.pack}" not installed.` : "Nothing to uninstall.");
      return;
    }

    for (const pack of toRemove) {
      const firstAgentWorkspace = pack.agents[0]?.workspace;
      const workspaceRoot = firstAgentWorkspace
        ? path.dirname(firstAgentWorkspace)
        : path.join(resolveStoreWorkspacesRoot(), deriveTeamId(pack));
      const teamId = deriveTeamId(pack);
      console.log(`Uninstalling pack: ${pack.id}...`);
      await provisioner.uninstallTeam(project.id, teamId, workspaceRoot, pack.agents.map((a) => a.id));
      console.log(`✓ Uninstalled ${pack.id}`);
    }

    if (opts.all) {
      await removeRuntimeProject(project.id);
      console.log(`✓ Removed project registry entry: ${project.id}`);
    }

    if (opts.all && runtime === "openclaw") {
      await removeStoreGuidance();
      console.log("✓ Removed store guidance from main agent workspace.");
    }
  });

// ── agent ─────────────────────────────────────────────────────────────────────

const agentCmd = program
  .command("agent")
  .description("Manage installed agents");

agentCmd
  .command("list")
  .description("List installed (or available) agents")
  .action(async () => {
    const { agentList } = await import("./commands/agent.js");
    await agentList();
  });

agentCmd
  .command("show <id>")
  .description("Show details for an agent")
  .action(async (id: string) => {
    const { agentShow } = await import("./commands/agent.js");
    await agentShow(id);
  });

agentCmd
  .command("refresh <id>")
  .description("Re-render workspace files for an agent from its YAML template")
  .action(async (id: string) => {
    const { agentRefresh } = await import("./commands/agent.js");
    await agentRefresh(id);
  });

// ── team ──────────────────────────────────────────────────────────────────────

const teamCmd = program.command("team").description("Manage team templates");

teamCmd
  .command("list")
  .description("List all team templates")
  .action(async () => {
    const { teamList } = await import("./commands/team.js");
    await teamList();
  });

teamCmd
  .command("show <id>")
  .description("Show a team graph and shared memory config")
  .action(async (id: string) => {
    const { teamShow } = await import("./commands/team.js");
    await teamShow(id);
  });

// ── skill ─────────────────────────────────────────────────────────────────────

const skillCmd = program.command("skill").description("Manage skills");

skillCmd
  .command("list")
  .description("List available skills and their activation status")
  .action(async () => {
    const { skillList } = await import("./commands/skill.js");
    await skillList();
  });

skillCmd
  .command("show <id>")
  .description("Show skill details and env var status")
  .action(async (id: string) => {
    const { skillShow } = await import("./commands/skill.js");
    await skillShow(id);
  });

skillCmd
  .command("check")
  .description("Check activation status of all installed skills")
  .action(async () => {
    const { skillCheck } = await import("./commands/skill.js");
    await skillCheck();
  });

skillCmd
  .command("sync")
  .description("Discover OpenClaw-installed skills and sync availability inventory")
  .action(async () => {
    const { skillSync } = await import("./commands/skill.js");
    await skillSync();
  });

// ── project ───────────────────────────────────────────────────────────────────

const projectCmd = program.command("project").description("Project management");

projectCmd
  .command("list")
  .description("List installed projects from the runtime registry")
  .action(async () => {
    const { projectList } = await import("./commands/project.js");
    await projectList();
  });

projectCmd
  .command("show <id>")
  .description("Show runtime details for an installed project")
  .action(async (id: string) => {
    const { projectShow } = await import("./commands/project.js");
    await projectShow(id);
  });

projectCmd
  .command("status")
  .description("Show project installation status")
  .action(async () => {
    const { projectStatus } = await import("./commands/project.js");
    await projectStatus();
  });

projectCmd
  .command("kanban <team-id>")
  .description("Show the kanban board for a team")
  .action(async (teamId: string) => {
    const { projectKanban } = await import("./commands/project.js");
    await projectKanban(teamId);
  });

projectCmd
  .command("attach-agent <agent-id>")
  .description("Attach an existing native OpenClaw agent to the current project")
  .action(async (agentId: string) => {
    const { projectAttachAgent } = await import("./commands/project.js");
    await projectAttachAgent(agentId);
  });

projectCmd
  .command("detach-agent <agent-id>")
  .description("Detach a native OpenClaw agent from the current project")
  .action(async (agentId: string) => {
    const { projectDetachAgent } = await import("./commands/project.js");
    await projectDetachAgent(agentId);
  });

// ── starter ──────────────────────────────────────────────────────────────────

const starterCmd = program.command("starter").description("Manage starter demo projects");

starterCmd
  .command("list")
  .description("List starter definitions")
  .option("--search <query>", "Filter starters by query")
  .action(async (opts) => {
    const { starterList } = await import("./commands/starter.js");
    await starterList(opts.search);
  });

starterCmd
  .command("show <id>")
  .description("Show a starter definition")
  .action(async (id: string) => {
    const { starterShow } = await import("./commands/starter.js");
    await starterShow(id);
  });

starterCmd
  .command("suggest <query>")
  .description("Suggest starters similar to an idea")
  .action(async (query: string) => {
    const { starterSuggest } = await import("./commands/starter.js");
    await starterSuggest(query);
  });

starterCmd
  .command("init <id> [dir]")
  .description("Initialize a project from a starter")
  .option("--force", "Overwrite starter files if they already exist")
  .action(async (id: string, dir: string | undefined, opts) => {
    const { starterInit } = await import("./commands/starter.js");
    await starterInit(id, dir ?? process.cwd(), { force: opts.force });
  });

// ── diff ─────────────────────────────────────────────────────────────────────

program
  .command("diff")
  .description("Show what would change if you ran install against current lockfile")
  .action(async () => {
    const { runDiff } = await import("./commands/diff.js");
    await runDiff();
  });

// ── validate ─────────────────────────────────────────────────────────────────

program
  .command("validate")
  .description("Validate all templates against schema")
  .action(async () => {
    const { runValidate } = await import("./commands/validate.js");
    await runValidate();
  });

// ── scaffold ─────────────────────────────────────────────────────────────────

program
  .command("scaffold <kind> <name>")
  .description("Generate a starting workflow, module, validator, or Python module (kind: workflow|module|validator|python-module)")
  .option("-d, --dir <path>", "Directory to write into (default: cwd)")
  .option("--force", "Overwrite existing files")
  .option("--quiet", "Suppress output")
  .action(async (kind: string, name: string, opts: { dir?: string; force?: boolean; quiet?: boolean }) => {
    const { runScaffold } = await import("./commands/scaffold.js");
    try {
      await runScaffold(kind, name, opts);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

// ── compile ──────────────────────────────────────────────────────────────────

program
  .command("compile <source>")
  .description("Compile a TypeScript/JavaScript SDK workflow into malaclaw.yaml")
  .option("-o, --output <path>", "Write YAML to this path instead of stdout")
  .option("--workflow-only", "Emit just the workflow: block, not a full manifest")
  .option("--force", "Overwrite an output file that was not generated by compile")
  .option("--quiet", "Suppress advisory notices")
  .action(async (source: string, opts: { output?: string; workflowOnly?: boolean; force?: boolean; quiet?: boolean }) => {
    const { runCompile } = await import("./commands/compile.js");
    try {
      const result = await runCompile(source, opts);
      // Only the YAML goes to stdout, so `malaclaw compile x.ts > out.yaml` works.
      if (!result.outputPath) process.stdout.write(result.yaml);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

// ── flow ──────────────────────────────────────────────────────────────────────

const flow = program
  .command("flow")
  .description("Run and manage workflow flows (workflow: section in malaclaw.yaml)");

flow
  .command("run")
  .description("Run the workflow from current state (resumes automatically)")
  .option("--runtime <id>", "Worker runtime to use (default: workflow runtime_policy or dry-run)")
  .option("--reset", "Reinitialize state after a workflow definition change")
  .action(async (opts) => {
    const { runFlowRun } = await import("./commands/flow.js");
    await runFlowRun({ runtime: opts.runtime, reset: opts.reset });
  });

flow
  .command("status")
  .description("Show current flow state")
  .action(async () => {
    const { runFlowStatus } = await import("./commands/flow.js");
    await runFlowStatus();
  });

flow
  .command("approve <approvalId>")
  .description("Grant a pending approval, unblocking dependent stages")
  .action(async (approvalId) => {
    const { runFlowApprove } = await import("./commands/flow.js");
    await runFlowApprove(approvalId);
  });

flow
  .command("fork")
  .description("Copy this run into an independent workspace, restarting from a stage")
  .requiredOption("--from <stageId>", "Top-level stage the fork restarts from")
  .requiredOption("--name <branch>", "Branch name recorded in the fork's provenance")
  .requiredOption("--target <dir>", "Directory to materialize (must not contain a flow)")
  .action(async (opts: { from: string; name: string; target: string }) => {
    const { runFlowFork } = await import("./commands/flow.js");
    try {
      await runFlowFork(opts);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

flow
  .command("respond <approvalId>")
  .description("Record a typed operator response (approve|reject|revise) against a review gate")
  .option("-f, --file <path>", "JSON response file")
  .option("--outcome <outcome>", "approve | reject | revise")
  .option("--feedback <text>", "Guidance injected into the next attempt")
  .option("--choice <value>", "Selected value when the review declared choices")
  .action(async (approvalId: string, opts: { file?: string; outcome?: string; feedback?: string; choice?: string }) => {
    const { runFlowRespond } = await import("./commands/flow.js");
    try {
      await runFlowRespond(approvalId, opts);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

flow
  .command("report")
  .description("List pending approvals for batch review")
  .action(async () => {
    const { runFlowReport } = await import("./commands/flow.js");
    await runFlowReport();
  });

flow
  .command("review")
  .description("Review pending approvals")
  .option("--batch", "Approve all pending review items")
  .action(async (opts) => {
    if (!opts.batch) {
      console.log("Use --batch to approve all pending review items.");
      return;
    }
    const { runFlowReviewBatch } = await import("./commands/flow.js");
    await runFlowReviewBatch();
  });

flow
  .command("continue")
  .description("Continue a workflow after approvals or blockers are cleared")
  .option("--runtime <id>", "Worker runtime to use (default: workflow runtime_policy or dry-run)")
  .action(async (opts) => {
    const { runFlowRun } = await import("./commands/flow.js");
    await runFlowRun({ runtime: opts.runtime });
  });

flow
  .command("pause")
  .description("Pause safely after the current unit checkpoints; no new work starts")
  .action(async () => {
    const { runFlowPause } = await import("./commands/flow.js");
    await runFlowPause();
  });

flow
  .command("cancel")
  .description("Emergency-cancel an in-flight worker; the interrupted unit remains pending")
  .requiredOption("--yes", "Confirm emergency cancellation")
  .action(async () => {
    const { runFlowCancel } = await import("./commands/flow.js");
    await runFlowCancel();
  });

flow
  .command("recover-orphan")
  .description("Recover a crashed scheduler after confirming no worker process remains")
  .requiredOption("--yes", "Confirm that the scheduler and its worker are no longer running")
  .action(async () => {
    const { runFlowRecoverOrphan } = await import("./commands/flow.js");
    await runFlowRecoverOrphan();
  });

flow
  .command("resume")
  .description("Clear an operator pause/cancellation and continue from preserved checkpoints")
  .option("--runtime <id>", "Worker runtime to use (default: workflow runtime_policy or dry-run)")
  .action(async (opts) => {
    const { runFlowResume } = await import("./commands/flow.js");
    await runFlowResume({ runtime: opts.runtime });
  });

flow
  .command("retry")
  .description("Reset failed units to pending without resetting completed workflow work")
  .action(async () => {
    const { runFlowRetry } = await import("./commands/flow.js");
    await runFlowRetry();
  });

flow
  .command("migrate")
  .description("Adopt an additive workflow update without resetting completed units")
  .action(async () => {
    const { runFlowMigrate } = await import("./commands/flow.js");
    await runFlowMigrate();
  });

flow
  .command("reopen <stageId>")
  .description("Re-run a top-level stage and downstream work without resetting earlier stages")
  .action(async (stageId) => {
    const { runFlowReopen } = await import("./commands/flow.js");
    await runFlowReopen(stageId);
  });

flow
  .command("operator-brief")
  .description("Print a provider-neutral status brief for a human or an operator loop")
  .action(async () => {
    const { runFlowOperatorBrief } = await import("./commands/flow.js");
    await runFlowOperatorBrief();
  });

flow
  .command("supervise")
  .description("Keep retrying a resumable flow: backoff on blockers, poll on approvals (never auto-approves). Foreground; use nohup/tmux to detach.")
  .option("--runtime <id>", "Worker runtime to use (default: workflow runtime_policy or dry-run)")
  .option("--retry-minutes <n>", "Base delay before retrying a blocked flow", "5")
  .option("--max-retry-minutes <n>", "Backoff cap", "60")
  .option("--max-hours <n>", "Supervision deadline; the flow stays paused after it", "168")
  .option("--detach", "Run the supervisor as an independent background process")
  .action(async (opts) => {
    const { runFlowSupervise } = await import("./commands/flow.js");
    await runFlowSupervise({
      runtime: opts.runtime,
      retryMinutes: Number(opts.retryMinutes),
      maxRetryMinutes: Number(opts.maxRetryMinutes),
      maxHours: Number(opts.maxHours),
      detach: Boolean(opts.detach),
    });
  });

flow
  .command("runtimes")
  .description("Check worker runtime availability")
  .option("--runtime <id>", "Only check one runtime")
  .action(async (opts) => {
    const { runFlowRuntimes } = await import("./commands/flow.js");
    await runFlowRuntimes({ runtime: opts.runtime });
  });

flow
  .command("smoke-runtime")
  .description("Run a one-stage smoke workflow against a worker runtime")
  .requiredOption("--runtime <id>", "Worker runtime to smoke, e.g. dry-run, codex, claude-code, openai-compatible")
  .option("--workspace <dir>", "Workspace to use; defaults to a temporary directory")
  .option("--report-dir <dir>", "Directory for the Markdown smoke report", "reports")
  .option("--model <model>", "Model override for runtimes that support it")
  .option("--cleanup", "Remove the generated temporary workspace after the run")
  .action(async (opts) => {
    const { runFlowRuntimeSmoke } = await import("./commands/flow.js");
    await runFlowRuntimeSmoke({
      runtime: opts.runtime,
      workspace: opts.workspace,
      reportDir: opts.reportDir,
      model: opts.model,
      cleanup: opts.cleanup,
    });
  });

// ── doctor ────────────────────────────────────────────────────────────────────

program
  .command("doctor")
  .description("Health check: validate installation, env vars, and agent configs")
  .option("--fix", "Attempt to auto-fix issues")
  .action(async (opts) => {
    const { runDoctor } = await import("./commands/doctor.js");
    await runDoctor(opts.fix);
  });

// ── dashboard ────────────────────────────────────────────────────────────────

program
  .command("dashboard")
  .description("Start the web dashboard")
  .option("--port <port>", "Server port", "3456")
  .option("--host <host>", "Bind host", "127.0.0.1")
  .option("--auth-token <token>", "Bearer token for API authentication")
  .action(async (opts) => {
    const { runDashboard } = await import("./commands/dashboard.js");
    await runDashboard({ port: parseInt(opts.port), host: opts.host, authToken: opts.authToken });
  });

const dashboardExtensions = program
  .command("dashboard-extensions")
  .description("Inspect dashboard server extensions (env + ~/.malaclaw/dashboard.yaml)");

dashboardExtensions
  .command("list")
  .description("List configured dashboard server extensions and their sources")
  .action(async () => {
    const { runDashboardExtensionsList } = await import("./commands/dashboard.js");
    await runDashboardExtensionsList();
  });

dashboardExtensions
  .command("doctor")
  .description("Try loading each configured extension and report problems")
  .action(async () => {
    const { runDashboardExtensionsDoctor } = await import("./commands/dashboard.js");
    await runDashboardExtensionsDoctor();
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
