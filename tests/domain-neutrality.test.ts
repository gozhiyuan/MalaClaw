import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";

/** Vocabulary that belongs to a domain layer, never to the kernel.
 *
 * The kernel compares numbers against compiled criteria and moves declared
 * bytes. The moment it knows what a citation IS, the two repositories have one
 * implementation with two owners. */
const FORBIDDEN = /\b(citation|manuscript|chapter|landmark|scholarly|bibliograph|figure_spec)\b/i;

type Allowed = { file: string; terms: string[]; reason: string; occurrences: string[] };

describe("domain neutrality", () => {
  it("keeps domain vocabulary out of the kernel", async () => {
    const allow: Allowed[] = JSON.parse(await fs.readFile("tests/domain-allowlist.json", "utf-8"));
    const byFile = new Map(allow.map((entry) => [entry.file, entry]));
    const offenders: string[] = [];
    async function scan(dir: string): Promise<void> {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { await scan(full); continue; }
        if (!full.endsWith(".ts")) continue;
        const rel = full.split(path.sep).join("/");
        const permitted = byFile.get(rel);
        const body = await fs.readFile(full, "utf-8");
        body.split("\n").forEach((line, index) => {
          const hit = FORBIDDEN.exec(line);
          if (!hit) return;
          // Allowlisted per OCCURRENCE, not per file or even per term. Once
          // `chapter` was allowed anywhere in engine.ts, every future mention
          // in that file passed unreviewed — the allowlist had become a mute
          // button for the file. The reviewed line itself is what is
          // permitted; a new one, or an edited one, has to be looked at.
          if (permitted?.occurrences.includes(line.trim())) return;
          offenders.push(`${rel}:${index + 1}: ${line.trim()}`);
        });
      }
    }
    await scan("src");
    expect(offenders, `domain vocabulary in the kernel:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("requires a recorded reason for every allowlist entry", async () => {
    const allow: Allowed[] = JSON.parse(await fs.readFile("tests/domain-allowlist.json", "utf-8"));
    for (const entry of allow) {
      // An allowlist nobody has to justify is a mute button.
      expect(entry.reason.length, entry.file).toBeGreaterThan(20);
      expect(entry.terms.length, entry.file).toBeGreaterThan(0);
      expect(entry.occurrences.length, entry.file).toBeGreaterThan(0);
      await expect(fs.stat(entry.file), `${entry.file} no longer exists`).resolves.toBeTruthy();
    }
  });

  it("still catches a new mention in an already-allowlisted file", async () => {
    const allow: Allowed[] = JSON.parse(await fs.readFile("tests/domain-allowlist.json", "utf-8"));
    const entry = allow.find((candidate) => candidate.file === "src/lib/workflow/engine.ts")!;
    // The permitted line, edited. An allowlist keyed on the file — or even on
    // the term — would wave this through.
    const smuggled = `${entry.occurrences[0]} // chapter counting lives here now`;
    expect(entry.occurrences.includes(smuggled.trim())).toBe(false);
    expect(FORBIDDEN.test(smuggled)).toBe(true);
  });
});
