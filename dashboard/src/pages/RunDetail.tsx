import { useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useArtifactPreview, useRun, useRunAction, useRunArtifacts } from "../hooks/useApi";
import { buildGraphModel } from "../features/runs/graph-model";
import { RunGraph } from "../features/runs/RunGraph";
import { RunTimeline } from "../features/runs/RunTimeline";
import { ArtifactPreview, Disclosure, EmptyState, ErrorState, Inspector, RawData, Skeleton, SplitPane, StatusBadge, type ArtifactKind } from "../components/ui";

/**
 * Run detail (plan section 11): a graph/timeline toggle in the centre, a
 * contextual unit inspector docked right, and raw state behind progressive
 * disclosure rather than on the page by default.
 */
export function RunDetail() {
  const { runId = "" } = useParams();
  const run = useRun(runId);
  const action = useRunAction(runId);
  const artifacts = useRunArtifacts(runId);
  const navigate = useNavigate();
  const [selected, setSelected] = useState<string>();
  const [view, setView] = useState<"graph" | "timeline">("graph");
  const [hideSettled, setHideSettled] = useState(false);
  const [selectedPhase, setSelectedPhase] = useState<string>();
  const [selectedArtifact, setSelectedArtifact] = useState<string>();
  const preview = useArtifactPreview(runId, selectedArtifact);

  if (run.isLoading) return <Skeleton rows={8} label="Loading run" />;
  if (run.isError || !run.data) {
    return <ErrorState title="Could not load this registered run" error={run.error} onRetry={() => navigate("/runs")} />;
  }

  const nodes = buildGraphModel(run.data.units);
  const unit = nodes.find((node) => node.id === selected);
  const unitArtifacts = (artifacts.data ?? []).filter((artifact) => !selected || artifact.path.includes(selected));

  return (
    <div className="run-detail">
      <div className="page-intro">
        <div>
          <h1 className="page-title">{run.data.projectName}</h1>
          <p>Registered run · updated {new Date(run.data.updatedAt).toLocaleString()}</p>
        </div>
        <StatusBadge status={run.data.status}>{run.data.status.replaceAll("_", " ")}</StatusBadge>
      </div>

      <section className="run-actions" aria-label="Run controls">
        <button type="button" onClick={() => action.mutate({ action: "pause" })} disabled={action.isPending || run.data.status !== "running"}>Pause after current unit</button>
        <button type="button" onClick={() => action.mutate({ action: "resume" })} disabled={action.isPending || !["paused_by_operator", "cancelled"].includes(run.data.status)}>Resume</button>
        <button
          type="button" className="danger-button" disabled={action.isPending || run.data.status !== "running"}
          onClick={() => { if (window.confirm("Cancel this run? In-flight work stops and pending work remains for an explicit resume.")) action.mutate({ action: "cancel", confirmed: true }); }}
        >Cancel</button>
        {action.error && <span className="danger">{action.error.message}</span>}
        {/* Plan task UI-2.5: every browser action names its CLI equivalent. */}
        <Disclosure summary="CLI equivalent">
          <code className="ui-mono">malaclaw flow pause | resume | cancel</code>
        </Disclosure>
      </section>

      {run.data.phaseSummaries.length > 0 && (
        <section className="run-phases" aria-label="Workflow phases">
          {run.data.phaseSummaries.map((phase, index) => (
            <div className="run-phase" key={phase.id}>
              {index > 0 && <span className="run-phase-connector" aria-hidden="true">→</span>}
              <button type="button" className="run-phase-button" aria-pressed={selectedPhase === phase.id} onClick={() => setSelectedPhase((current) => current === phase.id ? undefined : phase.id)} title={phase.description}>
                <span className="run-phase-name">{phase.title}</span>
                <span className="run-phase-progress">{phase.completedUnits}/{phase.totalUnits} units</span>
                <StatusBadge status={phase.status}>{phase.status}</StatusBadge>
              </button>
            </div>
          ))}
        </section>
      )}

      <SplitPane
        main={(
          <section className="overview-section" aria-labelledby="run-units">
            <div className="page-intro">
              <h2 id="run-units">{view === "graph" ? "Units" : "Timeline"}</h2>
              <div className="app-header-actions">
                <button type="button" className="shell-button" aria-pressed={view === "graph"} onClick={() => setView("graph")}>Graph</button>
                <button type="button" className="shell-button" aria-pressed={view === "timeline"} onClick={() => setView("timeline")}>Timeline</button>
                {view === "graph" && (
                  <label className="ui-state-hint">
                    <input type="checkbox" checked={hideSettled} onChange={(event) => setHideSettled(event.target.checked)} /> Hide settled
                  </label>
                )}
              </div>
            </div>
            {view === "graph"
              ? <RunGraph nodes={nodes} selected={selected} onSelect={setSelected} hideSettled={hideSettled} phases={run.data.phaseCatalog} selectedPhase={selectedPhase} />
              : <RunTimeline events={run.data.events} selected={selected} onSelect={setSelected} />}
          </section>
        )}
        aside={(
          <Inspector
            title={unit ? <>Unit <code className="ui-mono">{unit.id}</code></> : "Inspector"}
            tabs={unit ? [
              {
                id: "summary", label: "Summary", content: (
                  <dl className="unit-summary">
                    <div><dt>Status</dt><dd><StatusBadge status={unit.status}>{unit.status}</StatusBadge></dd></div>
                    <div><dt>Phase</dt><dd>{unit.phase ?? "unassigned"}</dd></div>
                    <div><dt>Group</dt><dd>{unit.group ?? "top level"}</dd></div>
                    <div><dt>Attempts</dt><dd>{unit.attempts}</dd></div>
                    <div><dt>Rounds</dt><dd>{unit.rounds ?? 0}</dd></div>
                    <div><dt>Requested runtime</dt><dd>{unit.requestedRuntime ?? "—"}</dd></div>
                    <div><dt>Actual runtime</dt><dd>{unit.actualRuntime ?? "not started"}</dd></div>
                    <div><dt>Requested model</dt><dd>{unit.requestedModel ?? "not assigned"}</dd></div>
                    <div><dt>Actual model</dt><dd>{unit.actualModel ?? "not started"}</dd></div>
                    <div><dt>Requested reasoning effort</dt><dd>{unit.requestedModelReasoningEffort ?? "not assigned"}</dd></div>
                    <div><dt>Actual reasoning effort</dt><dd>{unit.actualModelReasoningEffort ?? "not started"}</dd></div>
                    {unit.lastError && <div><dt>Outcome</dt><dd className="danger">{unit.lastError}</dd></div>}
                  </dl>
                ),
              },
              {
                id: "artifacts", label: "Artifacts", content: unitArtifacts.length === 0
                  ? <EmptyState title="No declared artifact matches this unit" />
                  : (
                    <ul className="artifact-list">
                      {unitArtifacts.map((artifact) => (
                        <li key={artifact.id}>
                          <button type="button" onClick={() => setSelectedArtifact(artifact.id)}>{artifact.path}</button>
                          <small>{artifact.kind} · {artifact.bytes.toLocaleString()} B</small>
                        </li>
                      ))}
                    </ul>
                  ),
              },
              {
                id: "events", label: "Events", content: (
                  <ol className="event-list">
                    {run.data.events.filter((event) => event.key === unit.id).slice(-40).map((event, index) => (
                      <li key={index}><code className="ui-mono">{String(event.type)}</code> <small>{String(event.ts ?? "")}</small></li>
                    ))}
                  </ol>
                ),
              },
            ] : [{ id: "empty", label: "Summary", content: <EmptyState title="Select a unit" hint="Choose a unit in the graph or timeline to inspect its durable state." /> }]}
          />
        )}
      />

      {selectedArtifact && (
        <section className="overview-section" aria-label="Artifact preview">
          <h2>{preview.data?.artifact.path ?? "Artifact"}</h2>
          {preview.isError
            ? <ErrorState title="This artifact cannot be previewed in the browser" error={preview.error} />
            : (
              <ArtifactPreview
                name={preview.data?.artifact.path ?? "artifact"}
                kind={(preview.data?.artifact.kind ?? "text") as ArtifactKind}
                content={preview.data?.content}
                truncated={preview.data?.truncated}
                downloadHref={`/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(selectedArtifact)}/download`}
              />
            )}
        </section>
      )}

      {run.data.pendingApprovals.length > 0 && (
        <section className="overview-section">
          <h2>Pending approvals</h2>
          <ul>{run.data.pendingApprovals.map((approval) => <li key={approval.id}><code className="ui-mono">{approval.id}</code> · {approval.stageId}</li>)}</ul>
          <p>Respond from the review inbox, or run <code className="ui-mono">malaclaw flow approve &lt;approval-id&gt;</code>.</p>
        </section>
      )}

      {/* Raw durable state stays collapsed: it is the last resort in the
          progressive-disclosure chain, not the default view. */}
      <Disclosure summary="Raw run state" tone="sensitive">
        <RawData name={`${runId}-state.json`} text={JSON.stringify(run.data, null, 2)} />
      </Disclosure>
    </div>
  );
}
