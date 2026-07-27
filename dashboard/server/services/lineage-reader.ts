import fs from "node:fs/promises";
import path from "node:path";
import { resolveWithin } from "../../../dist/lib/workflow/safe-paths.js";

type JsonRecord = Record<string, unknown>;
export type LineageView = {
  lineage: JsonRecord;
  researchState: JsonRecord | null;
  deadEnds: JsonRecord[];
  studyAudits: Array<{ studyId: string; audit: JsonRecord }>;
  teams: JsonRecord | null;
  reproduction: JsonRecord[];
  authorization: AuthorizationView | null;
};

/**
 * Lease projection. The lease names which secrets a job may request; it never
 * carries their values, and this view forwards only the budget envelope and
 * policy so a dashboard viewer cannot read anything a workspace file would not
 * already show them.
 */
export type AuthorizationView = {
  mode: "unattended";
  configSha256: string;
  issuedAt?: string;
  expiresAt?: string;
  expired: boolean;
  approvedBy?: string;
  networkPolicy?: string;
  allowedHosts: string[];
  allowedSecretNames: string[];
  limits: Record<string, number>;
};

async function readJson(file: string): Promise<JsonRecord | null> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
  } catch {
    return null;
  }
}

async function readJsonLines(file: string): Promise<JsonRecord[]> {
  try {
    const raw = await fs.readFile(file, "utf8");
    return raw.split("\n").filter(Boolean).flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line);
        return value !== null && typeof value === "object" && !Array.isArray(value) ? [value as JsonRecord] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

/** Project scientific lineage from fixed LongExperiment artifact locations.
 * No browser-supplied file path is accepted; callers have already resolved a
 * runtime-registered workspace. */
export async function readLineageView(workspace: string): Promise<LineageView> {
  const lineage = await readJson(resolveWithin(workspace, "runs/lineage.json"));
  if (!lineage) throw Object.assign(new Error("No LongExperiment lineage is available for this registered run"), { statusCode: 404 });
  const studiesDir = resolveWithin(workspace, "results/studies");
  let studyNames: string[] = [];
  try { studyNames = await fs.readdir(studiesDir); } catch { /* a lineage can exist before compute */ }
  const studyAudits = (await Promise.all(studyNames.sort().map(async (studyId) => {
    const audit = await readJson(path.join(studiesDir, studyId, "audit.json"));
    return audit ? { studyId, audit } : null;
  }))).filter((item): item is { studyId: string; audit: JsonRecord } => item !== null);
  return {
    lineage,
    researchState: await readJson(resolveWithin(workspace, "runs/research-state.json")),
    deadEnds: await readDeadEnds(workspace),
    studyAudits,
    teams: await readJson(resolveWithin(workspace, "runs/team-roster.json")),
    reproduction: await readReproductionVerdicts(workspace),
    authorization: await readAuthorization(workspace),
  };
}

/**
 * Dead-end memory is written as a single `dead-ends.json` document
 * ({version, evidence[], closed_families[]}), not as JSON Lines. The `.jsonl`
 * fallback covers the append-only layout named in the plan so an older
 * workspace still surfaces its negative knowledge.
 */
async function readDeadEnds(workspace: string): Promise<JsonRecord[]> {
  const memory = await readJson(resolveWithin(workspace, "runs/dead-ends.json"));
  if (memory && Array.isArray(memory.evidence)) {
    return (memory.evidence as unknown[]).filter((entry): entry is JsonRecord => entry !== null && typeof entry === "object" && !Array.isArray(entry));
  }
  return readJsonLines(resolveWithin(workspace, "runs/dead-ends.jsonl"));
}

async function readReproductionVerdicts(workspace: string): Promise<JsonRecord[]> {
  const document = await readJson(resolveWithin(workspace, "results/reproduction-verdicts.json"));
  const verdicts = document && Array.isArray(document.verdicts) ? document.verdicts : [];
  return (verdicts as unknown[]).filter((entry): entry is JsonRecord => entry !== null && typeof entry === "object" && !Array.isArray(entry));
}

async function readAuthorization(workspace: string): Promise<AuthorizationView | null> {
  const lease = await readJson(resolveWithin(workspace, ".longexperiment/authorization.json"));
  if (!lease) return null;
  const expiresAt = typeof lease.expires_at === "string" ? lease.expires_at : undefined;
  const limits: Record<string, number> = {};
  for (const key of ["max_trials", "max_gpu_hours", "max_wall_hours", "max_storage_gb", "max_cost_usd", "max_recorded_tokens"]) {
    if (typeof lease[key] === "number") limits[key] = lease[key] as number;
  }
  return {
    mode: "unattended",
    configSha256: typeof lease.config_sha256 === "string" ? lease.config_sha256 : "unknown",
    issuedAt: typeof lease.issued_at === "string" ? lease.issued_at : undefined,
    expiresAt,
    expired: expiresAt ? Date.parse(expiresAt) < Date.now() : false,
    approvedBy: typeof lease.approved_by === "string" ? lease.approved_by : undefined,
    networkPolicy: typeof lease.network_policy === "string" ? lease.network_policy : undefined,
    allowedHosts: Array.isArray(lease.allowed_hosts) ? lease.allowed_hosts.filter((host): host is string => typeof host === "string") : [],
    // Names only. A lease never contains secret values, and this must not
    // become the first place one appears.
    allowedSecretNames: Array.isArray(lease.allowed_secret_names) ? lease.allowed_secret_names.filter((name): name is string => typeof name === "string") : [],
    limits,
  };
}
