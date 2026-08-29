import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useRuns, type DashboardRun } from "../hooks/useApi";
import { notifyCompletion, requestCompletionNotices } from "../lib/completion-notice";
import { DataTable, EmptyState, ErrorState, Skeleton, StatusBadge, type Column } from "../components/ui";

/**
 * Global active-run surface (plan section 10.3). A run row answers "what is
 * this, how urgent is it, and what is blocking it" without opening the run.
 */
export function Runs() {
  const runs = useRuns();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (runs.data ?? []).filter((run) => {
      if (status !== "all" && run.status !== status) return false;
      if (!needle) return true;
      return run.projectName.toLowerCase().includes(needle) || run.id.toLowerCase().includes(needle);
    });
  }, [runs.data, query, status]);

  const statuses = useMemo(() => [...new Set((runs.data ?? []).map((run) => run.status))].sort(), [runs.data]);

  // Completion wake-up: a long run that finishes while the operator is on
  // another tab still reaches them (plan task LE-9.4).
  useEffect(() => { void notifyCompletion(runs.data ?? []); }, [runs.data]);

  const columns: Column<DashboardRun>[] = [
    { key: "project", header: "Project", render: (run) => run.projectName },
    { key: "status", header: "Status", render: (run) => <StatusBadge status={run.status}>{run.status.replaceAll("_", " ")}</StatusBadge> },
    { key: "phase", header: "Current phase", render: (run) => run.phaseSummaries.find((phase) => phase.id === run.currentPhase)?.title ?? "—" },
    { key: "work", header: "Current work", render: (run) => run.units.filter((unit) => unit.status === "running").map((unit) => unit.id).join(", ") || "—", mono: true },
    { key: "reviews", header: "Pending reviews", render: (run) => run.pendingApprovals.length || "—" },
    { key: "blockers", header: "Blocked units", render: (run) => run.units.filter((unit) => unit.lastError).length || "—" },
    { key: "updated", header: "Last progress", render: (run) => new Date(run.updatedAt).toLocaleString() },
  ];

  if (runs.isLoading) return <Skeleton rows={6} label="Loading runs" />;
  if (runs.isError) return <ErrorState title="Could not load runs" error={runs.error} onRetry={() => runs.refetch()} />;

  return (
    <div>
      <div className="page-intro">
        <div>
          <h1 className="page-title">Active runs</h1>
          <p>The durable flow in this dashboard’s local workspace. Selecting a row opens its state.</p>
        </div>
        {/* Permission is requested from an explicit gesture, never on load. */}
        <button type="button" className="shell-button" onClick={() => void requestCompletionNotices()}>
          Notify me when a run finishes
        </button>
      </div>
      <section className="overview-section" aria-label="Run filters">
        <label>
          <span className="sr-only">Search runs</span>
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search project or run id…" />
        </label>
        <label>
          <span className="sr-only">Filter by status</span>
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="all">All statuses</option>
            {statuses.map((value) => <option key={value} value={value}>{value.replaceAll("_", " ")}</option>)}
          </select>
        </label>
      </section>
      <DataTable
        caption="Active runs"
        columns={columns}
        rows={rows}
        rowKey={(run) => run.id}
        onActivate={(run) => navigate(`/runs/${encodeURIComponent(run.id)}`)}
        empty={<EmptyState title="No runs match this view" hint="Run a workflow in this workspace, or clear the filters above." />}
      />
    </div>
  );
}
