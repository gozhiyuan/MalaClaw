import { useMemo, useState } from "react";
import type { OverviewProject, OverviewRun } from "../../lib/types";

type Props = { projects: OverviewProject[]; runs: OverviewRun[]; onOpenRun: (run: OverviewRun) => void };

const statusLabel = (status: string) => status.replaceAll("_", " ");

export function ActiveRunsTable({ projects, runs, onOpenRun }: Props) {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const projectNames = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  const visibleRuns = runs.filter((run) => {
    const name = projectNames.get(run.projectId) ?? run.projectId;
    return (status === "all" || run.status === status) && name.toLowerCase().includes(search.toLowerCase());
  });
  const statuses = [...new Set(runs.map((run) => run.status))];

  return (
    <section className="overview-section" aria-labelledby="active-runs-heading">
      <div className="overview-section-heading">
        <div><h2 id="active-runs-heading">Active runs</h2><p>Local flow-state snapshot; usage is not estimated here.</p></div>
        <div className="table-filters">
          <label><span className="sr-only">Search projects</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search projects" /></label>
          <label><span className="sr-only">Filter by status</span><select value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">All statuses</option>{statuses.map((value) => <option key={value} value={value}>{statusLabel(value)}</option>)}</select></label>
        </div>
      </div>
      {visibleRuns.length === 0 ? <p className="empty-panel">No active flows match this view.</p> : (
        <div className="table-scroll"><table className="runs-table"><thead><tr><th>Project</th><th>Status</th><th>Current work</th><th>Reviews</th><th>Failures</th><th><span className="sr-only">Open</span></th></tr></thead>
          <tbody>{visibleRuns.map((run) => <tr key={run.projectId}><td>{projectNames.get(run.projectId) ?? run.projectId}</td><td><span className={`status-badge status-${run.status}`}>{statusLabel(run.status)}</span></td><td>{run.runningUnits}/{run.totalUnits} units</td><td>{run.pendingApprovals}</td><td>{run.failedUnits}</td><td><button type="button" className="table-action" onClick={() => onOpenRun(run)}>Open flow<span className="sr-only"> for {projectNames.get(run.projectId) ?? run.projectId}</span></button></td></tr>)}</tbody>
        </table></div>
      )}
    </section>
  );
}
