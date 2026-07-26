import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";

export const SCAFFOLD_KINDS = ["workflow", "module", "validator", "python-module"] as const;
export type ScaffoldKind = (typeof SCAFFOLD_KINDS)[number];

export type ScaffoldOptions = {
  /** Directory to write into. Defaults to the current working directory. */
  dir?: string;
  force?: boolean;
  quiet?: boolean;
};

export type ScaffoldResult = {
  kind: ScaffoldKind;
  name: string;
  files: string[];
};

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Bundled templates live next to the package, not under src/. */
function templatesRoot(): string {
  const here = path.dirname(url.fileURLToPath(import.meta.url));
  // dist/commands -> package root, or src/commands -> repo root.
  return process.env.MALACLAW_BUNDLED_TEMPLATES
    ?? path.resolve(here, "..", "..", "templates");
}

type Substitutions = Record<string, string>;

function substitutions(name: string): Substitutions {
  const words = name.split("-").filter(Boolean);
  const camel = words
    .map((word, index) => (index === 0 ? word : word[0].toUpperCase() + word.slice(1)))
    .join("");
  return {
    name,
    nameSnake: words.join("_"),
    nameCamel: camel,
    NameCamel: camel[0].toUpperCase() + camel.slice(1),
    Name: words.map((word) => word[0].toUpperCase() + word.slice(1)).join(" "),
  };
}

function render(template: string, values: Substitutions): string {
  // Only substitute keys we know about, so a template can still contain literal
  // {{item.id}} foreach templates meant for the generated workflow.
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? values[key] : match,
  );
}

/** Which template files each kind emits, and their output names. */
const LAYOUT: Record<ScaffoldKind, Array<{ template: string; output: (name: string) => string }>> = {
  workflow: [
    { template: "workflow/workflow.ts.template", output: (name) => `${name}.workflow.ts` },
  ],
  module: [
    { template: "module/module.ts.template", output: (name) => `${name}.module.ts` },
  ],
  validator: [
    { template: "validator/validator.mjs.template", output: (name) => `${name}.validator.mjs` },
  ],
  "python-module": [
    { template: "python-module/adapter.py.template", output: (name) => `${name.replaceAll("-", "_")}_adapter.py` },
    { template: "python-module/README.md.template", output: () => "README.md" },
  ],
};

const NEXT_STEPS: Record<ScaffoldKind, string[]> = {
  workflow: [
    "Review the generated stages and owners, then:",
    "  malaclaw compile <file> --output malaclaw.yaml",
    "  malaclaw validate",
    "  malaclaw flow run --runtime dry-run",
    "",
    "The scaffold pins runtime_policy.primary to dry-run. Change it only after",
    "you have read the workflow and are ready to spend model budget.",
  ],
  module: [
    "Build every stage with the provided ctx so ids stay namespaced, then use it:",
    "  composeWorkflow(useModule(<module>, { as: \"<instance>\" }))",
  ],
  validator: [
    "Wire it into a stage with validator_commands, then test it standalone:",
    "  MALACLAW_WORKSPACE=. MALACLAW_VALIDATOR_OUTPUTS='[\"plan.md\"]' node <file>",
  ],
  "python-module": [
    "Install the template's Python dependencies in an isolated environment, then:",
    "  printf '{\"protocol\":1,\"operation\":\"example\"}' | MALACLAW_WORKSPACE=. python <adapter>.py",
    "Declare every emitted artifact in the calling stage before wiring it into a workflow.",
  ],
};

/**
 * Generate a starting point for a workflow, module, or validator.
 *
 * Scaffolding writes files and nothing else: it never installs dependencies,
 * never contacts the network, never writes secrets, and never starts a flow.
 * Generated workflows pin `runtime_policy.primary: dry-run` so the first run
 * of freshly generated code cannot spend model budget by accident.
 */
export async function runScaffold(
  kind: string,
  name: string,
  options: ScaffoldOptions = {},
): Promise<ScaffoldResult> {
  if (!(SCAFFOLD_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`Unknown scaffold kind "${kind}". Expected one of: ${SCAFFOLD_KINDS.join(", ")}.`);
  }
  if (!NAME_PATTERN.test(name)) {
    throw new Error(
      `Name "${name}" must be lowercase alphanumeric with hyphens ` +
      "(it becomes part of ids and filenames).",
    );
  }

  const scaffoldKind = kind as ScaffoldKind;
  const targetDir = path.resolve(options.dir ?? process.cwd());
  const values = substitutions(name);
  const written: string[] = [];

  for (const entry of LAYOUT[scaffoldKind]) {
    const templatePath = path.join(templatesRoot(), "scaffold", entry.template);
    let template: string;
    try {
      template = await fs.readFile(templatePath, "utf-8");
    } catch {
      throw new Error(`Missing bundled scaffold template: ${templatePath}`);
    }

    const outputPath = path.join(targetDir, entry.output(name));
    if (options.force !== true) {
      try {
        await fs.access(outputPath);
        throw new Error(`${outputPath} already exists. Re-run with --force to overwrite it.`);
      } catch (error) {
        // Only "already exists" is fatal; ENOENT is the happy path.
        if (error instanceof Error && error.message.includes("already exists")) throw error;
      }
    }

    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, render(template, values), "utf-8");
    written.push(outputPath);
  }

  if (options.quiet !== true) {
    for (const file of written) console.log(`created ${path.relative(process.cwd(), file) || file}`);
    console.log("");
    for (const line of NEXT_STEPS[scaffoldKind]) console.log(line);
  }

  return { kind: scaffoldKind, name, files: written };
}
