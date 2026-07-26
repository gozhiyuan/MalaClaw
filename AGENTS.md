# MalaClaw agent guide

MalaClaw is a durable execution control plane. Keep `malaclaw.yaml` as the
canonical IR; do not add a competing scheduler or persistence layer. Harness
workers make judgments, while scripts validate artifacts, provenance, limits,
and release gates. Run `npm test`, `npm run build`, and `git diff --check` for
changed engine behavior. Never expose prompts, artifact bodies, credentials, or
private reasoning through telemetry or the dashboard by default.
