# Dashboard API inventory at UI-0.2 (historical baseline)

Baseline captured *before* the operator-first redesign: every endpoint the SPA
depended on at that point, how it was refreshed, and what the redesign intended
to do with it.

> **This is a snapshot, not current state.** It is deliberately left as captured
> so the migration record stays readable. Some endpoints listed here no longer
> exist — in particular the provisioning surfaces (`/api/starters`,
> `/api/starters/:id/init`) were removed in 2.0.0 along with the `starters/`,
> `demo-projects/`, and `packs/` catalog. For what the server serves today, read
> `dashboard/server/routes/`.

**Why this exists:** UI-3.1 introduces a normalized run API and UI-3.6 retires
the Flow page. This document is the record of what must keep working during
that migration — §21 of the redesign plan requires the existing API to remain
available while the new surfaces land.

## Data endpoints

| Endpoint | Query key | Refresh | Redesign disposition |
| --- | --- | --- | --- |
| `GET /api/projects` | `["projects"]` | WS `projects:changed` → invalidate | Keep; becomes the project registry's backing store (UI-2.1) |
| `GET /api/projects/:id` | `["projects", id]` | WS invalidate | Keep |
| `GET /api/projects/:id/kanban/:teamId` | `["kanban", p, t]` | WS `memory:changed` | Keep (team memory surface) |
| `GET /api/projects/:id/log/:teamId` | `["log", p, t]` | WS `memory:changed` | Keep |
| `GET /api/projects/:id/blockers/:teamId` | `["blockers", p, t]` | WS invalidate | Folded into the alert model (UI-2.3) |
| `GET /api/teams`, `/api/teams/:id` | `["teams"]` | manual | Keep |
| `GET /api/agents`, `/api/agents/:id` | `["agents"]` | manual | Keep |
| `GET /api/skills`, `/api/skills/check` | `["skills"]`, `["skillCheck"]` | WS `skills:changed` | Keep |
| `GET /api/starters`, `/api/starters/:id` | `["starters"]` | manual | Keep |
| `GET /api/manifest` | `["manifest"]` | WS `manifest:changed` | Becomes the workflow-studio source (UI-7) |
| `GET /api/diff` | `["diff"]` | after install | Keep |
| `GET /api/health` | `["health"]` | manual | Feeds runtime health in the context header |
| `GET /api/usage` | `["usage"]` | WS gateway events | Feeds the cockpit metric strip (UI-2.3) |
| `GET /api/usage/agents` | `["agentStatuses"]` | WS gateway events | Keep |
| `GET /api/ping` | — | — | Liveness only |

## Flow endpoints

These are the ones the redesign replaces first.

| Endpoint | Notes | Redesign disposition |
| --- | --- | --- |
| `GET /api/flow?dir=<abs>` | **Takes an absolute workspace path.** Returns state, stages, loops, dispatches, usage, usageByUnit, blockers, file lists and the last 50 events in one payload. | Superseded by `GET /api/runs/:runId` (UI-3.1). Absolute paths become a privileged action behind the project registry (UI-2.1). |
| `GET /api/flow/file?dir&kind&name` | `kind` is `logs`\|`prompts`; name is pattern-restricted; tail-limited to 20 KB. | Superseded by `GET /api/runs/:runId/files/:kind/:name` |
| `POST /api/flow/approve` | `{ dir, approvalId }` | Becomes `POST /api/reviews/:id/respond` (UI-4.1), keeping approve-only compatibility until typed feedback lands (MC-5) |
| `POST /api/flow/approve-all` | `{ dir }` | Bulk action; requires explicit confirmation in the new UI |
| `POST /api/flow/pause` | `{ dir }` | `POST /api/runs/:runId/pause` |
| `POST /api/flow/resume` | `{ dir }` | `POST /api/runs/:runId/resume` |
| `POST /api/flow/cancel` | `{ dir, confirm }` | `POST /api/runs/:runId/cancel` |

Not yet present, required by the redesign: `retry`, `reopen`, `fork`
(fork depends on MC-6).

## Mutating endpoints

| Endpoint | Notes |
| --- | --- |
| `PUT /api/manifest` | Writes `malaclaw.yaml`. Invalidates `manifest` + `diff`. |
| `POST /api/install` | Long-running; guarded by an install mutex with a 5-minute timeout. |
| `POST /api/skills/sync` | Invalidates `skills` + `skillCheck`. |
| `POST /api/starters/:id/init` | Scaffolds a project. |
| `PUT /api/projects/:id/kanban/:teamId` | Goes through `MemoryWriter`, which enforces shared-memory ownership. |

## Real-time channel

`GET /ws` — WebSocket. Events are **notifications, not data**: the client
invalidates React Query keys rather than merging payloads.

Emitted today (from `server/watcher.ts` and the gateway client):

```text
projects:changed      skills:changed        manifest:changed
lockfile:changed      agent:status-changed  memory:changed
```

As of UI-0.4 every event is wrapped in a versioned envelope:

```json
{ "version": 1, "id": 42, "timestamp": "…", "type": "memory:changed",
  "projectId": "p1", "payload": { "projectId": "p1", "teamId": "t1" } }
```

Payload fields are still mirrored at the top level, so existing consumers keep
working. `id` is a monotonic per-process cursor backed by a bounded replay
buffer (`EventLog`), which is what makes reconnect-and-replay possible; a
client whose cursor has fallen out of the retained window is told there is a
gap and must re-fetch a snapshot rather than trust an incremental replay.

## Known gaps the redesign must close

1. **Absolute paths are a privileged interface.** `?dir=` accepts any absolute
   path. The browser should address runs by id (UI-2.1, §18.3).
2. **`/ws` bypasses bearer auth** in the current middleware (§2.3). Any remote
   exposure must authenticate the stream too.
3. **Flow updates poll every 2.5s** rather than using the event stream (UI-2.4).
4. **No global views.** There is no cross-project active-run list and no review
   inbox; the operator must already know which workspace to open.
5. **One oversized payload.** `GET /api/flow` returns everything about a run,
   including a 50-event tail, with no pagination or field selection.
6. **Prompts and logs are not redacted** and are served without size caps
   beyond the 20 KB tail (§18.4).
