import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLineageView } from "../services/lineage-reader.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

describe("lineage reader", () => {
  it("projects only fixed LongExperiment lineage artifacts", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-lineage-")); dirs.push(workspace);
    await fs.mkdir(path.join(workspace, "runs"), { recursive: true });
    await fs.mkdir(path.join(workspace, "results", "studies", "primary"), { recursive: true });
    await fs.writeFile(path.join(workspace, "runs", "lineage.json"), JSON.stringify({ version: 1, champion_node_id: "candidate-1" }));
    await fs.writeFile(path.join(workspace, "runs", "research-state.json"), JSON.stringify({ version: 1, status: "running" }));
    await fs.writeFile(path.join(workspace, "runs", "dead-ends.jsonl"), JSON.stringify({ id: "candidate-0" }) + "\ninvalid\n");
    await fs.writeFile(path.join(workspace, "results", "studies", "primary", "audit.json"), JSON.stringify({ status: "passed" }));
    await expect(readLineageView(workspace)).resolves.toMatchObject({ lineage: { champion_node_id: "candidate-1" }, researchState: { status: "running" }, deadEnds: [{ id: "candidate-0" }], studyAudits: [{ studyId: "primary", audit: { status: "passed" } }] });
  });

  // The dead-end module writes a single `dead-ends.json` memory document; the
  // plan's workspace layout names `dead-ends.jsonl`. Reading only the latter
  // silently showed zero dead ends for every real workspace.
  it("reads the dead-end memory document, not just the append-only fallback", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-lineage-memory-")); dirs.push(workspace);
    await fs.mkdir(path.join(workspace, "runs"), { recursive: true });
    await fs.writeFile(path.join(workspace, "runs", "lineage.json"), JSON.stringify({ version: 1, champion_node_id: "baseline" }));
    await fs.writeFile(path.join(workspace, "runs", "dead-ends.json"), JSON.stringify({
      version: 1,
      evidence: [{ candidate_node_id: "cand-a", hypothesis_family: "capacity", outcome: "discarded", reason: "no improvement outside noise" }],
      closed_families: [],
    }));

    const view = await readLineageView(workspace);
    expect(view.deadEnds).toEqual([{ candidate_node_id: "cand-a", hypothesis_family: "capacity", outcome: "discarded", reason: "no improvement outside noise" }]);
  });

  it("projects an authorization lease without forwarding secret values", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-lineage-lease-")); dirs.push(workspace);
    await fs.mkdir(path.join(workspace, "runs"), { recursive: true });
    await fs.mkdir(path.join(workspace, ".longexperiment"), { recursive: true });
    await fs.writeFile(path.join(workspace, "runs", "lineage.json"), JSON.stringify({ version: 1, champion_node_id: "baseline" }));
    await fs.writeFile(path.join(workspace, ".longexperiment", "authorization.json"), JSON.stringify({
      version: 1, config_sha256: "a".repeat(64), issued_at: "2026-07-01T00:00:00.000Z", expires_at: "2026-07-02T00:00:00.000Z",
      max_trials: 30, max_gpu_hours: 8, max_wall_hours: 12, max_storage_gb: 50,
      network_policy: "allowlist", allowed_hosts: ["pypi.org"], allowed_secret_names: ["HF_TOKEN"],
      approved_by: "operator", secret_values: { HF_TOKEN: "hf_should_never_appear" },
    }));

    const view = await readLineageView(workspace);
    expect(view.authorization).toMatchObject({
      mode: "unattended", expired: true, approvedBy: "operator", networkPolicy: "allowlist",
      allowedHosts: ["pypi.org"], allowedSecretNames: ["HF_TOKEN"],
      limits: { max_trials: 30, max_gpu_hours: 8, max_wall_hours: 12, max_storage_gb: 50 },
    });
    // A lease should not carry secret values, and this projection must not be
    // the place one first becomes visible.
    expect(JSON.stringify(view.authorization)).not.toContain("hf_should_never_appear");
  });

  it("returns empty team and reproduction projections rather than failing", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-lineage-empty-")); dirs.push(workspace);
    await fs.mkdir(path.join(workspace, "runs"), { recursive: true });
    await fs.writeFile(path.join(workspace, "runs", "lineage.json"), JSON.stringify({ version: 1, champion_node_id: "baseline" }));

    const view = await readLineageView(workspace);
    expect(view).toMatchObject({ teams: null, reproduction: [], authorization: null, deadEnds: [] });
  });
});
