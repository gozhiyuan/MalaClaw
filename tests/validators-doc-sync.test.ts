import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import url from "node:url";
import { BUILTIN_VALIDATOR_IDS, isBuiltinValidator, runValidators } from "../src/lib/workflow/validators.js";

const repoRoot = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const HOW_IT_WORKS = path.join(repoRoot, "docs", "how-it-works.md");

/** Pull the backticked bullet IDs out of the `## Validators` section, stopping
 *  at the next `##` heading so unrelated code fences are never scraped. */
function documentedValidatorIds(markdown: string): string[] {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => /^##\s+Validators\s*$/.test(line));
  if (start === -1) throw new Error("docs/how-it-works.md has no '## Validators' section");

  const ids: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const match = /^\s*-\s+`([a-z0-9_]+)`\s*$/.exec(line);
    if (match) ids.push(match[1]);
  }
  return ids.sort();
}

describe("built-in validator registry", () => {
  it("documents exactly the validators the runtime implements", async () => {
    const markdown = await fs.readFile(HOW_IT_WORKS, "utf-8");
    expect(documentedValidatorIds(markdown)).toEqual([...BUILTIN_VALIDATOR_IDS]);
  });

  it("exports a non-empty, sorted, frozen registry", () => {
    expect(BUILTIN_VALIDATOR_IDS.length).toBeGreaterThan(0);
    expect([...BUILTIN_VALIDATOR_IDS]).toEqual([...BUILTIN_VALIDATOR_IDS].sort());
    expect(Object.isFrozen(BUILTIN_VALIDATOR_IDS)).toBe(true);
  });

  it("agrees with the membership predicate", () => {
    for (const id of BUILTIN_VALIDATOR_IDS) expect(isBuiltinValidator(id)).toBe(true);
    expect(isBuiltinValidator("definitely_not_a_validator")).toBe(false);
  });

  it("does not treat inherited Object properties as validators", () => {
    // `builtins` is a plain object literal; a naive `builtins[name]` lookup
    // would resolve "constructor" or "toString" to a function and silently
    // pass a stage that declared a garbage validator name.
    expect(isBuiltinValidator("constructor")).toBe(false);
    expect(isBuiltinValidator("toString")).toBe(false);
  });

  it("fails closed on a prototype-chain validator name", async () => {
    const ws = await fs.mkdtemp(path.join(repoRoot, "node_modules", ".tmp-validators-"));
    try {
      const report = await runValidators(["toString"], [], ws);
      expect(report.pass).toBe(false);
      expect(report.findings.join("\n")).toMatch(/unknown validator "toString"/);
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

describe("json_parseable", () => {
  async function workspace(files: Record<string, string>): Promise<string> {
    const dir = await fs.mkdtemp(path.join(repoRoot, "node_modules", ".tmp-json-val-"));
    for (const [rel, content] of Object.entries(files)) {
      const filePath = path.join(dir, rel);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content, "utf-8");
    }
    return dir;
  }

  it("passes on valid JSON", async () => {
    const ws = await workspace({ "reports/scorecard.json": JSON.stringify({ score: 8.5 }) });
    try {
      const report = await runValidators(["json_parseable"], ["reports/scorecard.json"], ws);
      expect(report).toEqual({ pass: true, findings: [], items: [] });
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it("reports truncated JSON with the parser detail", async () => {
    const ws = await workspace({ "reports/scorecard.json": '{"score":' });
    try {
      const report = await runValidators(["json_parseable"], ["reports/scorecard.json"], ws);
      expect(report.pass).toBe(false);
      expect(report.findings[0]).toMatch(/^json_parseable: "reports\/scorecard\.json" is not valid JSON \(/);
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it("reports a missing output", async () => {
    const ws = await workspace({});
    try {
      const report = await runValidators(["json_parseable"], ["reports/scorecard.json"], ws);
      expect(report.findings).toEqual(['json_parseable: "reports/scorecard.json" was not produced']);
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it("ignores non-.json outputs, including .jsonl", async () => {
    // The two validators must not overlap: ".jsonl" never ends with ".json".
    const ws = await workspace({ "corpus.jsonl": "{}\n", "draft.md": "# hi" });
    try {
      const report = await runValidators(["json_parseable"], ["corpus.jsonl", "draft.md"], ws);
      expect(report).toEqual({ pass: true, findings: [], items: [] });
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it("skips glob and unresolved-template outputs", async () => {
    const ws = await workspace({});
    try {
      const report = await runValidators(
        ["json_parseable"],
        ["evidence/section-*.json", "results/{{item.id}}.json"],
        ws,
      );
      expect(report).toEqual({ pass: true, findings: [], items: [] });
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});
