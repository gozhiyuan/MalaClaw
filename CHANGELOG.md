# Changelog

## 1.1.0 — 2026-07-26

### Added

- Typed TypeScript authoring SDK, exported as the `malaclaw/sdk` subpath with
  bundled `.d.ts`: `defineWorkflow`, stage/foreach/loop/action builders, YAML
  emitter, and `malaclaw compile`.
- Compile-time workflow modules (`defineModule`, `useModule`, `composeWorkflow`)
  that expand before validation, so the engine only ever sees ordinary stages.
- Structured artifact contracts: an output may carry a `schema_ref`, validated
  after worker success, with path-specific findings injected into the retry
  prompt. Canonical IR exported to `schemas/manifest.schema.json`.
- Built-in validator registry with typed findings, plus a structured subprocess
  validator protocol.
- Typed human review: an approval may ask a question with choices and a response
  schema. Responses persist as immutable, versioned artifacts.
- Checkpoint forks (`malaclaw flow fork`) with recorded parent provenance.
- Opt-in OpenTelemetry export of allowlisted operational metadata only.
- Schema-derived Python authoring SDK under `python/`.
- Rebuilt dashboard: design tokens, shared UI primitives, operator cockpit, run
  graph/timeline, review inbox, artifact explorer, experiment lineage, and a
  workflow studio with a save preflight.
- `npm run smoke:execution` — validates every checked-in example through the
  engine and executes a real flow. Wired into CI.

### Fixed

Each of these blocked an entire category of use and was found by running
workflows rather than compiling them.

- **Foreach commands never resolved item templates.** `stepToSpec` mapped every
  path-bearing field except `command`, so a step passing `{{item.id}}` as an
  argument received the literal template. This blocked all item-scoped script
  execution.
- **`Manifest.parse` was not idempotent.** `normalizeOutputs` adds
  `output_contracts` and the unit schemas are `.strict()`, so re-parsing threw.
  `malaclaw validate` loads then resolves — two parses — so every workflow using
  a `schema_ref` output failed validation.
- **`required_output_exists` passed vacuously on glob-only outputs.** A stage
  whose every declared output was a glob could produce nothing and still report
  success. Globs are now enforced when no concrete output exists; an incidental
  glob beside a concrete output stays optional.
- **A Claude-Code-shaped tool grant was presented to Codex as authoritative.**
  `allowed_tools` maps to `--allowedTools`, which Codex ignores; the prompt still
  listed those names as the stage's grant, so the worker concluded it had no
  usable tools. Runtimes now declare `enforcesToolGrant`.
- Review responses could silently overwrite a recorded human decision; they are
  now written per revision with an exclusive flag.
- Telemetry export no longer forwards free-form `reason` prose, and its dynamic
  import can no longer raise an unhandled rejection.

### Changed

- `docs/how-it-works.md` documents the `required_output_exists` glob rule.
- `docs/crew-level1-evaluation.md` records the measured MC-10.1 result and
  defers MC-10.2 through MC-10.6 with explicit triggers.
