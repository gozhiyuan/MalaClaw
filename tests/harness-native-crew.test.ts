import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";
import YAML from "yaml";
import { Manifest } from "../src/lib/schema.js";
import { validateArtifactSchemas } from "../src/lib/workflow/json-schema-validator.js";
import { renderUnitPrompt } from "../src/lib/workflow/prompt.js";

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");

describe("harness-native crew fixture", () => {
  it("keeps delegation inside one dry-run, tool-bounded stage", async () => {
    const manifest = Manifest.parse(YAML.parse(await fs.readFile(path.join(root, "examples/workflows/harness-native-crew/malaclaw.yaml"), "utf8")));
    const stage = manifest.workflow!.stages[0];
    expect(manifest.workflow!.runtime_policy?.primary).toBe("dry-run");
    // An omitted type is the existing standard-stage representation; this is
    // intentionally not a new engine-managed crew node.
    expect(stage.type).toBeUndefined();
    expect(stage.allowed_tools).toEqual(["Read", "Glob", "Grep"]);
    expect(stage.allowed_tools).not.toContain("Bash");
    expect(stage.output_contracts["reports/research-synthesis.json"]).toEqual({ schema_ref: "schemas/research-synthesis.schema.json" });
  });

  it("injects the bounded skill and requires a schema-valid final artifact", async () => {
    const skill = await fs.readFile(path.join(root, "examples/workflows/harness-native-crew/skills/research-team/SKILL.md"), "utf8");
    expect(skill).toBe(await fs.readFile(path.join(root, "skills/research-team/SKILL.md"), "utf8"));
    const prompt = renderUnitPrompt({ stage: { owner: "research-lead", inputs: [], optional_inputs: [], outputs: ["reports/research-synthesis.json"], tools: [], allowed_tools: ["Read", "Glob", "Grep"], validators: [] }, unitKey: "research_team", skillDocs: [{ path: "skills/research-team/SKILL.md", content: skill }] });
    expect(prompt).toContain("researcher");
    expect(prompt).toContain("critic");
    expect(prompt).not.toMatch(/Harness tools granted for this stage:\n- Bash/);
    const workspace = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "malaclaw-crew-schema-"));
    try {
      await fs.mkdir(path.join(workspace, "schemas"), { recursive: true });
      await fs.mkdir(path.join(workspace, "reports"), { recursive: true });
      await fs.copyFile(path.join(root, "examples/workflows/harness-native-crew/schemas/research-synthesis.schema.json"), path.join(workspace, "schemas/research-synthesis.schema.json"));
      await fs.writeFile(path.join(workspace, "reports/research-synthesis.json"), JSON.stringify({ question: "Is the design sound?", delegation_mode: "serial-fallback", claims: [{ claim: "The interface is bounded.", evidence: ["workflow contract"] }], critiques: ["No live harness evidence yet."], summary: "Promising, pending harness measurement." }));
      expect(await validateArtifactSchemas(workspace, { "reports/research-synthesis.json": { schema_ref: "schemas/research-synthesis.schema.json" } }, ["reports/research-synthesis.json"])).toEqual([]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});
