# `modular-report` example workflow

Composes the [`evidence-audit`](../../modules/evidence-audit) module **twice**,
at two different strictness levels, to show that a module is genuinely reusable.

```text
draft_outline          agent    brief.md          -> outline.json
draft_chapters         agent    outline.json      -> chapters/intro.md
initial_evidence_*     module   (lenient: 50%, locators optional)
revise                 agent    initial report    -> chapters/intro.md
final_evidence_*       module   (strict: 90%, locators required)
approve_release        human    final report
publish                script   chapters + report -> build/report.md
```

## Compile it

```bash
malaclaw compile examples/workflows/modular-report/workflow.ts \
  --output examples/workflows/modular-report/malaclaw.yaml
```

The two module instances expand to four ordinary stages:

```text
initial_evidence_build_ledger   initial_evidence_audit
final_evidence_build_ledger     final_evidence_audit
```

Nothing in the emitted YAML mentions modules — expansion is a compile-time
concern, so the engine gains no new concepts.

## What to notice

- **Stage ids are namespaced; artifact paths are not.** Each instance is given
  its own `ledgerPath` and `reportPath` in config. Forgetting that is the one
  real footgun when reusing a module, so the example does it explicitly.
- **Config drives behavior.** `initial` accepts 50% support and tolerates fuzzy
  locators so early drafting is not blocked; `final` demands 90% and exact
  locators before release.
- **`subflow("draft", …)`** namespaces two hand-written stages without the
  ceremony of a versioned module.
- **The audit report carries a JSON Schema contract**, so the engine validates
  the report's shape rather than trusting the script that wrote it.

## Running it

The module's stages use the `script` runtime, so this example runs with no
model access at all — see `tests/module-example.test.ts`, which executes the
module end to end and asserts the report contents. To run it yourself, copy the
module's `scripts/` and `evidence-audit.schema.json` into your workspace under
`scripts/evidence-audit/`, add a `sources.json`, then:

```bash
malaclaw validate
malaclaw flow run --runtime dry-run
```
