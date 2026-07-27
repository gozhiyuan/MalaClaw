import {
  agentStage,
  composeWorkflow,
  defineWorkflow,
  humanReview,
  scriptStage,
  subflow,
  useModule,
} from "../../../src/sdk/index.js";
import { evidenceAudit } from "../../modules/evidence-audit/module.ts";

/**
 * Example: the same module used twice, at different strictness levels.
 *
 * `initial` audits an early draft with a lenient floor so drafting is not
 * blocked; `final` re-audits the revised draft at release strictness. Both
 * instances expand to ordinary stages with namespaced ids — the engine sees no
 * modules at all.
 *
 * Compile with:
 *   malaclaw compile examples/workflows/modular-report/workflow.ts \
 *     --output examples/workflows/modular-report/malaclaw.yaml
 */
export default defineWorkflow({
  id: "modular-report",
  name: "Modular Report",
  description: "Reference workflow composing the evidence-audit module twice.",

  external_inputs: ["sources.json", "brief.md"],
  max_parallel: 2,

  stages: composeWorkflow(
    subflow("draft", (ctx) => [
      ctx.agent({
        id: "outline",
        owner: "writer",
        inputs: ["brief.md"],
        outputs: ["outline.json"],
        validators: ["json_parseable"],
      }),
      ctx.agent({
        id: "chapters",
        owner: "writer",
        inputs: ["outline.json"],
        outputs: ["chapters/intro.md"],
        validators: ["non_empty_markdown"],
      }),
    ]),

    // Lenient gate on the first pass: catch obvious problems without blocking.
    useModule(evidenceAudit, {
      as: "initial_evidence",
      config: {
        owner: "citation-auditor",
        minimumSupportRate: 0.5,
        requireExactLocators: false,
        ledgerPath: "evidence/initial-ledger.jsonl",
        reportPath: "reports/initial-evidence-audit.json",
      },
    }),

    [
      agentStage({
        id: "revise",
        owner: "writer",
        inputs: ["reports/initial-evidence-audit.json", "chapters/intro.md"],
        outputs: ["chapters/intro.md"],
        // Revision rewrites in place; the freshness check still requires a new
        // byte-for-byte version unless explicitly allowed.
        validators: ["non_empty_markdown"],
      }),
    ],

    // Release strictness on the second pass.
    useModule(evidenceAudit, {
      as: "final_evidence",
      config: {
        owner: "citation-auditor",
        minimumSupportRate: 0.9,
        requireExactLocators: true,
        ledgerPath: "evidence/final-ledger.jsonl",
        reportPath: "reports/final-evidence-audit.json",
      },
    }),

    [
      humanReview({
        id: "approve_release",
        owner: "pm",
        inputs: ["reports/final-evidence-audit.json"],
      }),
      scriptStage({
        id: "publish",
        owner: "pm",
        command: ["node", "scripts/publish.mjs"],
        inputs: ["chapters/intro.md", "reports/final-evidence-audit.json"],
        outputs: ["build/report.md"],
        validators: ["required_output_exists"],
      }),
    ],
  ),
});
