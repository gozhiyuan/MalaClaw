import { z } from "zod";
import { defineModule } from "../../../src/sdk/index.js";

/**
 * Reference module: build a citation ledger, then audit it.
 *
 * Deliberately backed by two tiny deterministic scripts rather than a real
 * domain package — the example exists to demonstrate the module contract
 * (config, namespacing, reuse, artifact wiring), not citation science.
 *
 * ```typescript
 * composeWorkflow(
 *   useModule(evidenceAudit, { as: "initial", config: { minimumSupportRate: 0.6 } }),
 *   useModule(evidenceAudit, { as: "final",   config: { minimumSupportRate: 0.95 } }),
 * )
 * ```
 */
export const evidenceAuditConfig = z.object({
  /** Directory of chapter markdown to scan for `[[source-id]]` markers. */
  chaptersDir: z.string().min(1).default("chapters"),
  /** JSON file listing the sources a citation may reference. */
  sourcesPath: z.string().min(1).default("sources.json"),
  /** Where the ledger and report land. Namespaced per instance by default. */
  ledgerPath: z.string().min(1).default("evidence/citation-ledger.jsonl"),
  reportPath: z.string().min(1).default("reports/evidence-audit.json"),
  /** Owner persona for both stages. Must exist in the project's teams. */
  owner: z.string().min(1).default("citation-auditor"),
  /** Reject citations without a precise locator. */
  requireExactLocators: z.boolean().default(true),
  /** Minimum fraction of citations that must resolve to a known source. */
  minimumSupportRate: z.number().min(0).max(1).default(0.9),
  /** Path prefix to the module's scripts, relative to the workspace. */
  scriptsDir: z.string().min(1).default("scripts/evidence-audit"),
});

export type EvidenceAuditConfig = z.infer<typeof evidenceAuditConfig>;

export const evidenceAudit = defineModule({
  id: "evidence-audit",
  version: "1.0.0",
  config: evidenceAuditConfig,
  inputs: ["chapters/*.md", "sources.json"],
  outputs: ["evidence/citation-ledger.jsonl", "reports/evidence-audit.json"],
  requiredCapabilities: ["declared_command_tool"],

  stages(ctx, config) {
    return [
      ctx.script({
        id: "build_ledger",
        title: "Extract citation markers into a ledger",
        owner: config.owner,
        command: ["node", `${config.scriptsDir}/build-ledger.mjs`, config.chaptersDir, config.ledgerPath],
        inputs: [],
        outputs: [config.ledgerPath],
        validators: ["required_output_exists", "jsonl_parseable"],
      }),
      ctx.script({
        id: "audit",
        title: "Score the ledger against the declared sources",
        owner: config.owner,
        command: [
          "node",
          `${config.scriptsDir}/audit.mjs`,
          config.ledgerPath,
          config.sourcesPath,
          config.reportPath,
          "--minimum-support-rate",
          String(config.minimumSupportRate),
          ...(config.requireExactLocators ? ["--require-exact-locators"] : []),
        ],
        inputs: [config.ledgerPath],
        outputs: [
          // A structured contract on the report: the module promises a shape,
          // and the engine enforces it rather than trusting the script.
          { path: config.reportPath, schema_ref: `${config.scriptsDir}/evidence-audit.schema.json` },
        ],
        validators: ["required_output_exists"],
      }),
    ];
  },
});
