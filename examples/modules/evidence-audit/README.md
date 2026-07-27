# `evidence-audit` reference module

A minimal, self-contained example of a reusable MalaClaw workflow module.

It exists to demonstrate the **module contract**, not citation science: the two
backing scripts are ~80 lines each and deliberately trivial.

## What it does

| Stage (local id) | Does |
| --- | --- |
| `build_ledger` | Scans chapter markdown for `[[source-id]]` markers, writes one JSONL row per citation with a `file:line` locator. |
| `audit` | Scores the ledger against `sources.json`, writes a report plus `reports/metrics.json`, and exits non-zero when the support rate is below the configured floor. |

## Using it

```typescript
import { composeWorkflow, defineWorkflow, useModule } from "malaclaw/sdk";
import { evidenceAudit } from "./examples/modules/evidence-audit/module.js";

export default defineWorkflow({
  id: "report",
  stages: composeWorkflow(
    useModule(evidenceAudit, {
      as: "final_evidence",
      config: { minimumSupportRate: 0.9, requireExactLocators: true },
    }),
  ),
});
```

Expands to stages `final_evidence_build_ledger` and `final_evidence_audit`.

## Configuration

| Option | Default | Meaning |
| --- | --- | --- |
| `chaptersDir` | `chapters` | Directory scanned for `.md` files. |
| `sourcesPath` | `sources.json` | Sources a citation may reference. |
| `ledgerPath` | `evidence/citation-ledger.jsonl` | Ledger output. |
| `reportPath` | `reports/evidence-audit.json` | Audit report output. |
| `owner` | `citation-auditor` | Persona for both stages; must exist in your teams. |
| `requireExactLocators` | `true` | Reject citations without a precise locator. |
| `minimumSupportRate` | `0.9` | Fraction of citations that must resolve. |
| `scriptsDir` | `scripts/evidence-audit` | Where the two scripts live in the workspace. |

When using the module twice, give each instance distinct `ledgerPath` and
`reportPath` values — namespacing applies to **stage ids**, not artifact paths.

## Points the example is making

1. **Compile-time only.** `useModule()` runs while authoring. The engine
   receives ordinary stages and has no module concept at runtime.
2. **Namespaced ids.** Stage ids come from `ctx`, so the same module can appear
   twice without colliding. A module that emits a bare id is rejected.
3. **Config is schema-validated.** Bad config fails at authoring time with a
   module-scoped error.
4. **Structured output contract.** The `audit` stage declares
   `schema_ref: evidence-audit.schema.json`, so the engine validates the
   report's shape instead of trusting the script.
5. **Deterministic.** No model calls, so the example runs identically in CI.

See [examples/workflows/modular-report](../../workflows/modular-report) for a
workflow that uses this module twice at different strictness levels.
