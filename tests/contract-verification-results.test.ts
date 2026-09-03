import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  VerificationResult, appendVerification, ingestVerificationEnvelope,
  readAllVerifications, verificationsFor, toOutcome,
} from "../src/lib/workflow/verifications.js";
import { evaluateContract, verificationKey } from "../src/lib/workflow/acceptance.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});
const STORE = ".malaclaw/observations";
async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-verify-"));
  dirs.push(dir);
  return dir;
}
const result = (o: Record<string, unknown> = {}) => VerificationResult.parse({
  verification_id: "figure_references", scope_key: "", request_id: "r1", status: "passed",
  input_digest: "a".repeat(64), verifier_digest: "c".repeat(64),
  sequence: 1, recorded_at: new Date().toISOString(), ...o,
});
const query = { verification_id: "figure_references", scope_key: "",
                input_digest: "a".repeat(64), verifier_digest: "c".repeat(64) };

async function envelope(dir: string, results: unknown[]): Promise<string> {
  const file = path.join(dir, "verifications.json");
  await fs.writeFile(file, JSON.stringify({ version: 1, results }), "utf-8");
  return file;
}
const emitted = (o: Record<string, unknown> = {}) => ({
  verification_id: "figure_references", scope_key: "", request_id: "r1", status: "passed",
  input_digest: "a".repeat(64), verifier_digest: "c".repeat(64), ...o,
});

describe("verification results", () => {
  it("allocates the sequence rather than accepting one", async () => {
    const dir = await workspace();
    const [stored] = await ingestVerificationEnvelope(dir, STORE, await envelope(dir, [emitted()]));
    expect(stored.sequence).toBeGreaterThan(0);
  });

  it("rejects a result carrying its own sequence", async () => {
    const dir = await workspace();
    await expect(ingestVerificationEnvelope(dir, STORE, await envelope(dir, [{ ...emitted(), sequence: 5 }])))
      .rejects.toThrow(/allocates them/);
  });

  it("rejects an unavailable result with no reason", async () => {
    const dir = await workspace();
    await expect(ingestVerificationEnvelope(dir, STORE, await envelope(dir, [{ ...emitted(), status: "unavailable" }])))
      .rejects.toThrow(/state why/);
  });

  it("does not select a result whose input digest differs", async () => {
    const dir = await workspace();
    await appendVerification(dir, STORE, result({ input_digest: "f".repeat(64) }));
    expect(await verificationsFor(dir, STORE, query)).toBeNull();
  });

  it("does not select a result recorded by different verifier code", async () => {
    const dir = await workspace();
    // A pass by a verifier that has since changed says nothing about the check
    // as it exists now.
    await appendVerification(dir, STORE, result({ verifier_digest: "9".repeat(64) }));
    expect(await verificationsFor(dir, STORE, query)).toBeNull();
  });

  it("selects the newest MATCHING result across an A to B to A change", async () => {
    const dir = await workspace();
    await appendVerification(dir, STORE, result({ sequence: 1, status: "failed", request_id: "r-a1" }));
    await appendVerification(dir, STORE, result({ sequence: 2, input_digest: "b".repeat(64), request_id: "r-b" }));
    await appendVerification(dir, STORE, result({ sequence: 3, status: "passed", request_id: "r-a2" }));
    // Not the first match and not the latest overall: the highest-sequence
    // result that still matches the current digests.
    expect((await verificationsFor(dir, STORE, query))?.request_id).toBe("r-a2");
  });

  it("selects the older matching result over a newer non-matching one", async () => {
    const dir = await workspace();
    await appendVerification(dir, STORE, result({ sequence: 1, request_id: "r-a" }));
    await appendVerification(dir, STORE, result({ sequence: 9, input_digest: "b".repeat(64), request_id: "r-b" }));
    expect((await verificationsFor(dir, STORE, query))?.request_id).toBe("r-a");
  });

  it("throws on a malformed stored result rather than skipping it", async () => {
    const dir = await workspace();
    const rel = await appendVerification(dir, STORE, result());
    await fs.writeFile(path.join(dir, path.dirname(rel), "broken.json"), '{"nope":1}', "utf-8");
    await expect(readAllVerifications(dir, STORE)).rejects.toThrow(/malformed verification/);
  });

  it("preserves the status all the way into contract evaluation", async () => {
    const dir = await workspace();
    const criterion = { kind: "verification" as const, verification_id: "figure_references",
                        scope_key: "", expect_pass: true };
    const id = verificationKey(criterion);
    for (const [status, expected] of [
      ["passed", "accepted"], ["failed", "unmet"],
      ["deferred", "pending_verification"], ["unavailable", "measurement_failed"],
    ] as const) {
      await fs.rm(path.join(dir, STORE), { recursive: true, force: true });
      await appendVerification(dir, STORE, result({
        status, ...(status === "unavailable" ? { reason: "verifier could not run" } : {}),
      }));
      const stored = (await verificationsFor(dir, STORE, query))!;
      expect(evaluateContract({
        acceptance: [criterion], must_improve: [], must_preserve: [],
        before: new Map(), after: new Map(), attempts: 1, pending: [], unavailable: [],
        verifications: new Map([[id, toOutcome(stored)]]),
        verification_requests: new Map([[id, "r1"]]),
      }), status).toBe(expected);
    }
  });
});

describe("store path safety", () => {
  it("refuses a verification id that would traverse out of the store", () => {
    // The id becomes a directory name and arrives from the domain layer — the
    // same boundary an LLM-authored plan crosses.
    for (const id of ["../../../escaped", "a/b", "..", "with space"]) {
      expect(() => result({ verification_id: id }), id).toThrow();
    }
  });

  it("keeps a legitimate parameterized id, which contains a colon", () => {
    expect(() => result({ verification_id: "taxonomy:memory-0a1b2c3d4e" })).not.toThrow();
  });

  it("writes a colon-bearing id inside the store, not as nested directories", async () => {
    const dir = await workspace();
    const rel = await appendVerification(dir, STORE, result({ verification_id: "taxonomy:memory-0a1b" }));
    expect(rel.startsWith(".malaclaw/observations/verifications/")).toBe(true);
    expect(rel).not.toContain("/..");
  });
});
