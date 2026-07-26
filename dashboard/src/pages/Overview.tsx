import { useNavigate } from "react-router-dom";
import { useOverview } from "../hooks/useApi";
import { MetricStrip } from "../features/overview/MetricStrip";
import { ActiveRunsTable } from "../features/overview/ActiveRunsTable";
import { AlertFeed } from "../features/overview/AlertFeed";
import { ComputeSummary } from "../features/overview/ComputeSummary";

export function Overview() {
  const overview = useOverview();
  const navigate = useNavigate();
  if (overview.isLoading) return <p className="page-state">Loading operator cockpit…</p>;
  if (overview.isError || !overview.data) return <p className="page-state danger">Could not load the operator cockpit: {overview.error?.message}</p>;
  const data = overview.data;
  const workers = data.activeRuns.reduce((total, run) => total + run.runningUnits, 0);
  const failed = data.attentionRuns.filter((run) => run.failedUnits > 0).length;
  const reviews = data.activeRuns.reduce((total, run) => total + run.pendingApprovals, 0);
  return <div className="overview-page"><div className="page-intro"><div><h1 className="page-title">Operator cockpit</h1><p>Local-first projection · reconciled every 30 seconds</p></div><time dateTime={data.generatedAt}>Updated {new Date(data.generatedAt).toLocaleTimeString()}</time></div>
    <MetricStrip metrics={[{ label: "Active runs", value: data.activeRuns.length, source: "exact flow state" }, { label: "Running workers", value: workers, source: "exact flow state" }, { label: "Pending reviews", value: reviews, source: "exact approvals" }, { label: "Failed runs", value: failed, source: "observed unit status" }]} />
    <div className="overview-layout"><ActiveRunsTable projects={data.projects} runs={data.activeRuns} onOpenRun={(run) => navigate(`/runs/${run.projectId}`)} /><div className="overview-rail"><AlertFeed projects={data.projects} runs={data.attentionRuns} /><ComputeSummary activeRuns={data.activeRuns.length} workers={workers} /></div></div>
  </div>;
}
