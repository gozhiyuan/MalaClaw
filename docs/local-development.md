# Local development

Use Node.js 22+.

```bash
npm install
npm run build
npm test
npm run smoke:execution
npm run smoke:package

cd dashboard
npm install
npm test
npm run build
```

Use `malaclaw flow run --runtime dry-run` for no-cost engine rehearsals. The
repository has no install/provisioner command or global runtime registry: test
new behavior through a project-local manifest in `examples/workflows/`.
