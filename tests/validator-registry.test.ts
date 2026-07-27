import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BUILTIN_VALIDATORS,
  BUILTIN_VALIDATOR_IDS,
  getBuiltinValidator,
  isBuiltinValidator,
} from "../src/lib/workflow/validator-registry.js";
import { runValidators } from "../src/lib/workflow/validators.js";
import { finding, isBlocking, ValidatorFinding } from "../src/lib/workflow/validator-types.js";
import { validationFailureClassFromItems } from "../src/lib/workflow/failures.js";

const tempDirs: string[] = [];
async function workspace(files: Record<string, string> = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-vreg-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const filePath = path.join(dir, rel);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf-8");
    if (rel.endsWith(".mjs")) await fs.chmod(filePath, 0o755);
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("built-in validator registry", () => {
  it("describes every validator it exposes", () => {
    for (const id of BUILTIN_VALIDATOR_IDS) {
      const validator = getBuiltinValidator(id);
      expect(validator, `${id} is listed but not resolvable`).toBeDefined();
      expect(validator!.id).toBe(id);
      expect(validator!.description.length).toBeGreaterThan(0);
      expect(validator!.appliesTo.length).toBeGreaterThan(0);
    }
  });

  it("is frozen and matches the id list exactly", () => {
    expect(Object.isFrozen(BUILTIN_VALIDATORS)).toBe(true);
    expect(Object.keys(BUILTIN_VALIDATORS).sort()).toEqual([...BUILTIN_VALIDATOR_IDS]);
  });

  it("keeps unknown names failing closed", async () => {
    const ws = await workspace();
    const report = await runValidators(["nope"], [], ws);
    expect(report.pass).toBe(false);
    expect(report.items[0]).toMatchObject({ code: "unknown_validator", retryable: false, severity: "error" });
  });

  it("does not resolve prototype-chain names", () => {
    expect(isBuiltinValidator("toString")).toBe(false);
    expect(getBuiltinValidator("constructor")).toBeUndefined();
  });
});

describe("structured findings", () => {
  it("keeps findings[] and items[] aligned", async () => {
    const ws = await workspace({ "a.md": "" });
    // a.md exists but is empty; b.md is missing entirely, so it trips both.
    const report = await runValidators(["required_output_exists", "non_empty_markdown"], ["a.md", "b.md"], ws);
    expect(report.findings).toEqual(report.items.map((item) => item.message));
    expect(report.items.map((item) => `${item.code}:${item.artifact}`).sort()).toEqual([
      "non_empty_markdown:a.md",
      "non_empty_markdown:b.md",
      "required_output_exists:b.md",
    ]);
  });

  it("attaches the artifact each finding is about", async () => {
    const ws = await workspace();
    const report = await runValidators(["required_output_exists"], ["reports/a.json"], ws);
    expect(report.items[0]).toMatchObject({ artifact: "reports/a.json", source: "required_output_exists" });
  });

  // A stage whose only declared output is a glob used to validate vacuously:
  // the glob was skipped as "not a single readable file", leaving nothing to
  // check, so a stage that produced no artifact at all reported success.
  it("fails a glob output that matches no file", async () => {
    const ws = await workspace({ "reports/other.json": "{}" });
    const report = await runValidators(["required_output_exists"], ["build/submission/*/manifest.json"], ws);
    expect(report.items.map((item) => item.artifact)).toEqual(["build/submission/*/manifest.json"]);
    expect(report.findings[0]).toMatch(/matched no file/);
  });

  it("passes a glob output once at least one file matches", async () => {
    const ws = await workspace({ "build/submission/2026-01-01/manifest.json": "{}" });
    const report = await runValidators(["required_output_exists"], ["build/submission/*/manifest.json"], ws);
    expect(report.items).toEqual([]);
  });

  it("still skips an unresolved item template rather than guessing", async () => {
    // `{{item.id}}` is substituted before a foreach step validates, so an
    // unresolved template here means there is nothing meaningful to check.
    const ws = await workspace();
    const report = await runValidators(["required_output_exists"], ["chapters/{{section.id}}.md"], ws);
    expect(report.items).toEqual([]);
  });

  it("treats only error severity as blocking", () => {
    expect(isBlocking(finding("x", "m", { severity: "warning" }))).toBe(false);
    expect(isBlocking(finding("x", "m", { severity: "info" }))).toBe(false);
    expect(isBlocking(finding("x", "m"))).toBe(true);
  });

  it("defaults severity to error and retryable to true", () => {
    expect(ValidatorFinding.parse({ code: "c", message: "m" }))
      .toMatchObject({ severity: "error", retryable: true });
  });
});

describe("failure classification from structured findings", () => {
  it("calls a non-retryable finding a deterministic contract failure", () => {
    // Retrying the worker cannot fix a broken schema or a typo'd validator
    // name, so classifying these as an LLM contract failure would send the
    // model into a pointless retry loop.
    expect(validationFailureClassFromItems("codex", [
      finding("json_schema_broken", "json_schema: schema_ref is not valid JSON", { retryable: false }),
    ])).toBe("deterministic_contract");

    expect(validationFailureClassFromItems("codex", [
      finding("unknown_validator", 'unknown validator "typo" (fail closed)', { retryable: false }),
    ])).toBe("deterministic_contract");
  });

  it("still classifies ordinary artifact problems by runtime", () => {
    const items = [finding("required_output_exists", 'required_output_exists: "a.md" was not produced')];
    expect(validationFailureClassFromItems("codex", items)).toBe("llm_contract");
    expect(validationFailureClassFromItems("script", items)).toBe("deterministic_contract");
  });

  it("ignores non-blocking findings when classifying", () => {
    expect(validationFailureClassFromItems("codex", [
      finding("style", "prose could be tighter", { severity: "warning", retryable: false }),
    ])).toBe("evidence_quality");
  });
});

describe("external validator protocol", () => {
  const protocolValidator = (body: string) =>
    `#!/usr/bin/env node\n${body}\n`;

  it("accepts a structured final JSON line and uses its findings", async () => {
    const ws = await workspace({
      "v.mjs": protocolValidator(`
console.log("some human-readable progress output");
console.log(JSON.stringify({
  protocol: 1,
  pass: false,
  findings: [{
    code: "missing_evidence_locator",
    message: "chapter-2 cites source-17 without an exact locator",
    retryable: true,
    severity: "error",
  }],
}));
process.exit(1);
`),
    });

    const report = await runValidators([], [], ws, [{ cmd: "node", args: ["v.mjs"] }]);
    expect(report.pass).toBe(false);
    expect(report.items).toHaveLength(1);
    expect(report.items[0]).toMatchObject({
      code: "missing_evidence_locator",
      message: "chapter-2 cites source-17 without an exact locator",
      severity: "error",
      retryable: true,
    });
    // Progress chatter before the JSON line must not become a finding.
    expect(report.findings).not.toContain("some human-readable progress output");
  });

  it("passes when the structured response says pass with exit 0", async () => {
    const ws = await workspace({
      "v.mjs": protocolValidator('console.log(JSON.stringify({ protocol: 1, pass: true, findings: [] }));'),
    });
    expect(await runValidators([], [], ws, [{ cmd: "node", args: ["v.mjs"] }]))
      .toMatchObject({ pass: true, findings: [] });
  });

  it("lets a structured warning pass without blocking", async () => {
    const ws = await workspace({
      "v.mjs": protocolValidator(`
console.log(JSON.stringify({
  protocol: 1, pass: true,
  findings: [{ code: "style", message: "prose could be tighter", severity: "warning" }],
}));
`),
    });
    const report = await runValidators([], [], ws, [{ cmd: "node", args: ["v.mjs"] }]);
    // Advisory: surfaced to the operator and the retry prompt, but not a gate.
    expect(report.pass).toBe(true);
    expect(report.items[0]).toMatchObject({ code: "style", severity: "warning" });
  });

  it("fails closed when the response claims pass but the process exits non-zero", async () => {
    const ws = await workspace({
      "v.mjs": protocolValidator(`
console.log(JSON.stringify({ protocol: 1, pass: true, findings: [] }));
process.exit(3);
`),
    });
    const report = await runValidators([], [], ws, [{ cmd: "node", args: ["v.mjs"] }]);
    expect(report.pass).toBe(false);
    expect(report.items[0]).toMatchObject({ code: "validator_protocol_conflict", retryable: false });
  });

  it("fails closed when the response says fail but lists no error finding", async () => {
    const ws = await workspace({
      "v.mjs": protocolValidator(`
console.log(JSON.stringify({ protocol: 1, pass: false, findings: [] }));
process.exit(1);
`),
    });
    const report = await runValidators([], [], ws, [{ cmd: "node", args: ["v.mjs"] }]);
    expect(report.pass).toBe(false);
    expect(report.items.at(-1)).toMatchObject({ code: "validator_failed" });
  });

  it("still supports the legacy exit-code + text contract", async () => {
    const ws = await workspace({
      "v.mjs": protocolValidator(`
console.error("chapters/two.md cites source-17 without a page locator");
process.exit(1);
`),
    });
    const report = await runValidators([], [], ws, [{ cmd: "node", args: ["v.mjs"] }]);
    expect(report.pass).toBe(false);
    expect(report.findings[0]).toMatch(/external validator node v\.mjs: chapters\/two\.md cites source-17/);
    expect(report.items[0].code).toBe("validator_failed");
  });

  it("ignores a malformed trailing JSON line and falls back to legacy mode", async () => {
    const ws = await workspace({
      "v.mjs": protocolValidator(`
console.log('{"protocol": 1, "pass"');
process.exit(1);
`),
    });
    const report = await runValidators([], [], ws, [{ cmd: "node", args: ["v.mjs"] }]);
    expect(report.pass).toBe(false);
    expect(report.items[0].code).toBe("validator_failed");
  });

  it("reports a validator that cannot start as non-retryable", async () => {
    const ws = await workspace();
    const report = await runValidators([], [], ws, [{ cmd: "definitely-not-a-binary-xyz", args: [] }]);
    expect(report.pass).toBe(false);
    expect(report.items[0]).toMatchObject({ code: "validator_failed_to_start", retryable: false });
  });

  it("runs validator commands before built-ins so normalizers can materialize outputs", async () => {
    // A normalizer writes the derived artifact; required_output_exists must
    // then see the file the command just produced, not a stale absence.
    const ws = await workspace({
      "normalize.mjs": protocolValidator(`
import fs from "node:fs";
fs.writeFileSync(process.env.MALACLAW_WORKSPACE + "/derived.json", JSON.stringify({ ok: true }));
console.log(JSON.stringify({ protocol: 1, pass: true, findings: [] }));
`),
    });
    const report = await runValidators(
      ["required_output_exists", "json_parseable"],
      ["derived.json"],
      ws,
      [{ cmd: "node", args: ["normalize.mjs"] }],
    );
    expect(report).toMatchObject({ pass: true, findings: [] });
  });
});
