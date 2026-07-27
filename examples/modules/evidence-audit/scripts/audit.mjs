#!/usr/bin/env node
/**
 * Deterministic fixture script for the evidence-audit reference module.
 *
 * Scores the ledger against the declared sources and writes a schema-shaped
 * report. Exits non-zero when the support rate is below the configured floor,
 * so the stage fails through MalaClaw's ordinary validator path.
 *
 * Usage:
 *   audit.mjs <ledger> <sources> <report> --minimum-support-rate <n> [--require-exact-locators]
 */
import fs from "node:fs/promises";
import path from "node:path";

const workspace = process.env.MALACLAW_WORKSPACE ?? process.cwd();
const [, , ledgerArg, sourcesArg, reportArg, ...flags] = process.argv;

const ledgerPath = path.resolve(workspace, ledgerArg ?? "evidence/citation-ledger.jsonl");
const sourcesPath = path.resolve(workspace, sourcesArg ?? "sources.json");
const reportPath = path.resolve(workspace, reportArg ?? "reports/evidence-audit.json");

const rateIndex = flags.indexOf("--minimum-support-rate");
const minimumSupportRate = rateIndex === -1 ? 0.9 : Number(flags[rateIndex + 1]);
const requireExactLocators = flags.includes("--require-exact-locators");

async function readJsonl(file) {
  try {
    const raw = await fs.readFile(file, "utf-8");
    return raw.split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf-8"));
  } catch {
    return fallback;
  }
}

const ledger = await readJsonl(ledgerPath);
const sources = await readJson(sourcesPath, { sources: [] });
const knownIds = new Set((sources.sources ?? []).map((source) => source.id));

const findings = [];
let supported = 0;

for (const row of ledger) {
  if (!knownIds.has(row.source_id)) {
    findings.push({
      code: "unknown_source",
      message: `${row.chapter} cites "${row.source_id}", which is not in the source list`,
      locator: row.locator,
    });
    continue;
  }
  if (requireExactLocators && !/:\d+$/.test(row.locator ?? "")) {
    findings.push({
      code: "missing_exact_locator",
      message: `${row.chapter} cites "${row.source_id}" without an exact locator`,
      locator: row.locator ?? "",
    });
    continue;
  }
  supported += 1;
}

const supportRate = ledger.length === 0 ? 1 : supported / ledger.length;
const pass = supportRate >= minimumSupportRate && findings.length === 0;

const report = {
  version: 1,
  citations: ledger.length,
  supported,
  support_rate: Number(supportRate.toFixed(4)),
  minimum_support_rate: minimumSupportRate,
  require_exact_locators: requireExactLocators,
  pass,
  findings,
};

await fs.mkdir(path.dirname(reportPath), { recursive: true });
await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8");

// Always write reports/metrics.json so a `when:` or `stop_when:` condition can
// read the support rate — this is the same metrics file the engine reads.
const metricsPath = path.resolve(workspace, "reports/metrics.json");
const metrics = await readJson(metricsPath, {});
metrics.claim_support_rate = report.support_rate;
metrics.evidence_audit_pass = pass ? 1 : 0;
await fs.mkdir(path.dirname(metricsPath), { recursive: true });
await fs.writeFile(metricsPath, `${JSON.stringify(metrics, null, 2)}\n`, "utf-8");

console.log(`audit: ${supported}/${ledger.length} supported (rate ${report.support_rate})`);
if (!pass) {
  for (const finding of findings) console.error(`${finding.code}: ${finding.message}`);
  console.error(`support rate ${report.support_rate} < required ${minimumSupportRate}`);
  process.exit(1);
}
