import { describe, expect, it } from "vitest";
import { findUnsupportedEnvelopePatterns, matchesEnvelope } from "../src/lib/schema.js";

/**
 * An envelope pattern that matches nothing is worse than no pattern at all.
 *
 * `fulltext/*.md` had no case in the matcher, so it fell through to the exact
 * comparison and matched no file. The declaring stage got an empty directory
 * in its task workspace and its validator reported the artifact missing —
 * a workspace defect wearing the costume of a contract failure. Seven stages
 * declared that pattern; sixteen declared `chapters/*.md`.
 */

describe("matchesEnvelope", () => {
  it("matches a wildcard inside the final segment", () => {
    expect(matchesEnvelope("evidence/section-*.json", "evidence/section-intro.json")).toBe(true);
    expect(matchesEnvelope("evidence/section-*.json", "evidence/coverage.json")).toBe(false);
    expect(matchesEnvelope("evidence/section-*.json", "evidence/section-intro.md")).toBe(false);
    expect(matchesEnvelope("evidence/section-*.json", "evidence/deep/section-a.json")).toBe(false);
  });

  it("matches a single-segment suffix glob", () => {
    expect(matchesEnvelope("fulltext/*.md", "fulltext/paper-a.md")).toBe(true);
    expect(matchesEnvelope("chapters/*.md", "chapters/introduction.md")).toBe(true);
    expect(matchesEnvelope("paper/sections/*.tex", "paper/sections/intro.tex")).toBe(true);
  });

  it("keeps a suffix glob inside one segment", () => {
    expect(matchesEnvelope("fulltext/*.md", "fulltext/nested/paper-a.md")).toBe(false);
  });

  it("respects the extension", () => {
    expect(matchesEnvelope("fulltext/*.md", "fulltext/manifest.json")).toBe(false);
    // `.md` must be an extension, not a coincidence inside a longer name.
    expect(matchesEnvelope("fulltext/*.md", "fulltext/readme.markdown")).toBe(false);
  });

  it("requires a non-empty name before the extension", () => {
    expect(matchesEnvelope("fulltext/*.md", "fulltext/.md")).toBe(false);
  });

  it("leaves the previously supported forms unchanged", () => {
    expect(matchesEnvelope("fulltext/**", "fulltext/a/b.md")).toBe(true);
    expect(matchesEnvelope("chapters/", "chapters/one.md")).toBe(true);
    expect(matchesEnvelope("sources/*", "sources/a.jsonl")).toBe(true);
    expect(matchesEnvelope("sources/*", "sources/deep/a.jsonl")).toBe(false);
    expect(matchesEnvelope("outline.json", "outline.json")).toBe(true);
    expect(matchesEnvelope("outline.json", "outline.md")).toBe(false);
  });

  it("does not widen anything: a suffix glob is narrower than the bare one", () => {
    const paths = ["fulltext/a.md", "fulltext/b.json", "fulltext/deep/c.md"];
    const bare = paths.filter((file) => matchesEnvelope("fulltext/*", file));
    const suffixed = paths.filter((file) => matchesEnvelope("fulltext/*.md", file));
    expect(suffixed.every((file) => bare.includes(file))).toBe(true);
    expect(suffixed.length).toBeLessThan(bare.length);
  });
});

describe("findUnsupportedEnvelopePatterns", () => {
  it("accepts every form the matcher understands", () => {
    expect(findUnsupportedEnvelopePatterns([
      "outline.json", "fulltext/**", "chapters/", "sources/*", "fulltext/*.md",
      "paper/sections/*.tex", "chapters/{{item.id}}.md",
    ])).toEqual([]);
  });

  it("refuses a wildcard in the middle of a path", () => {
    expect(findUnsupportedEnvelopePatterns([
      "build/submission/*/manifest.json",
      ".malaclaw/flow/checkpoints/**/evidence/source-packets.json",
    ])).toEqual([
      "build/submission/*/manifest.json",
      ".malaclaw/flow/checkpoints/**/evidence/source-packets.json",
    ]);
  });

  it("refuses a bare wildcard with no directory", () => {
    expect(findUnsupportedEnvelopePatterns(["*.md"])).toEqual(["*.md"]);
  });

  it("agrees with the matcher: anything it refuses would match nothing", () => {
    for (const pattern of findUnsupportedEnvelopePatterns([
      "build/submission/*/manifest.json", "*.md", "a/*/b/*.json",
    ])) {
      // The candidate a careless reader would expect it to match.
      const candidate = pattern.replace(/\*\*/g, "x").replace(/\*/g, "x");
      expect(matchesEnvelope(pattern, candidate), pattern).toBe(false);
    }
  });
});
