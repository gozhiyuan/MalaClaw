import type { OverviewProject, OverviewRun } from "../../lib/types";

export function AlertFeed({ projects, runs }: { projects: OverviewProject[]; runs: OverviewRun[] }) {
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const alerts = runs.flatMap((run) => [
    ...(run.pendingApprovals ? [{ run, kind: "Review waiting", detail: `${run.pendingApprovals} approval${run.pendingApprovals === 1 ? "" : "s"} needs a response.` }] : []),
    ...(run.failedUnits ? [{ run, kind: "Validation or execution failure", detail: `${run.failedUnits} failed unit${run.failedUnits === 1 ? "" : "s"} requires inspection.` }] : []),
  ]);
  return <section className="overview-section" aria-labelledby="attention-heading"><div className="overview-section-heading"><div><h2 id="attention-heading">Needs attention</h2><p>Derived from pending approvals and failed units.</p></div></div>
    {alerts.length === 0 ? <p className="empty-panel">No approvals or failed units need attention.</p> : <ul className="alert-feed">{alerts.map((alert, index) => <li key={`${alert.run.projectId}-${alert.kind}-${index}`}><strong>{alert.kind}</strong><span>{names.get(alert.run.projectId) ?? alert.run.projectId} · {alert.detail}</span></li>)}</ul>}
  </section>;
}
