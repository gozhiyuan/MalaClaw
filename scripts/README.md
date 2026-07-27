# Scripts

This directory is for maintained developer utilities.

## Current Scripts

```bash
scripts/build-dashboard.sh
```

Builds the root CLI, installs dashboard dependencies, builds the dashboard
frontend, and compiles the dashboard server.

## Removed Legacy Scripts

`generate-starters-from-usecases.mjs` was removed because it depended on a
sibling `awesome-openclaw-usecases` checkout and generated the older
OpenClaw-centered starter catalog. The catalog it produced — `starters/`,
`demo-projects/`, and `packs/` — was itself removed in 2.0.0. Workflow examples
now live in [`examples/`](../examples/README.md), and the catalogue of workflows
worth building is [`docs/use-cases.md`](../docs/use-cases.md).
