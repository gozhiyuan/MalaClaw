import { useState } from "react";
import { useRunCompute, useRunLineage, useRuns } from "../hooks/useApi";
import { DataTable, EmptyState, ErrorState, MetricCard, Skeleton, StatusBadge, type Column } from "../components/ui";

type LineageRow = { id?: string; parent_id?: string | null; status?: string; round_id?: string };

/**
 * Experiment lineage and compute (plan sections 15.1 and 15.3, tasks LE-9.1
 * and LE-9.2). Scientific parent/child is deliberately shown separately from
 * workflow execution order: a candidate's parent is its champion, not the
 * stage that ran before it.
 */
export function Experiments() {
  const runs = useRuns();
  const [runId, setRunId] = useState("");
  const activeRun = runId || runs.data?.[0]?.id || "";
  const lineage = useRunLineage(activeRun);
  const compute = useRunCompute(activeRun);

  if (runs.isLoading) return <Skeleton rows={5} label="Loading runs" />;
  if (runs.isError) return <ErrorState title="Could not load runs" error={runs.error} onRetry={() => runs.refetch()} />;
  if ((runs.data ?? []).length === 0) return <EmptyState title="No registered runs" hint="Experiment lineage is read from a registered project workspace." />;

  const champion = lineage.data?.lineage.champion_node_id;
  const nodes = (lineage.data?.lineage.nodes ?? []) as LineageRow[];
  const columns: Column<LineageRow>[] = [
    {
      key: "id", header: "Candidate", mono: true,
      render: (node) => <>{node.id ?? "unknown"}{node.id === champion && <> <StatusBadge status="success">champion</StatusBadge></>}</>,
    },
    { key: "parent", header: "Parent", render: (node) => node.parent_id ?? "baseline", mono: true },
    { key: "round", header: "Round", render: (node) => node.round_id ?? "baseline" },
    { key: "status", header: "Status", render: (node) => <StatusBadge status={node.status ?? "idle"}>{node.status ?? "unknown"}</StatusBadge> },
  ];

  return (
    <div>
      <div className="page-intro">
        <div>
          <h1 className="page-title">Experiments</h1>
          <p>Candidate ancestry, champion path, and durable remote compute for the selected workspace.</p>
        </div>
        <label>
          <span className="sr-only">Run</span>
          <select value={activeRun} onChange={(event) => setRunId(event.target.value)}>
            {runs.data?.map((run) => <option key={run.id} value={run.id}>{run.projectName}</option>)}
          </select>
        </label>
      </div>

      {lineage.isLoading && <Skeleton rows={4} label="Loading lineage" />}
      {lineage.isError && <EmptyState title="This workspace has no experiment lineage" hint="Lineage appears once a research loop has frozen a baseline." />}

      {lineage.data && (
        <>
          <section className="overview-section metric-row" aria-label="Research state">
            <MetricCard label="Champion" value={champion ?? "unresolved"} source="runs/lineage.json" precision="exact" />
            <MetricCard label="Round" value={lineage.data.researchState?.current_round ?? 0} source="runs/research-state.json" precision="exact" />
            <MetricCard label="Search status" value={lineage.data.researchState?.status ?? "not started"} source="runs/research-state.json" precision="exact" />
            <MetricCard label="Retained dead ends" value={lineage.data.deadEnds.length} source="runs/dead-ends.json" precision="exact" />
          </section>

          <section className="overview-section" aria-labelledby="lineage-heading">
            <h2 id="lineage-heading">Lineage</h2>
            <DataTable caption="Experiment lineage" columns={columns} rows={nodes} rowKey={(node) => node.id ?? Math.random().toString(36)} empty={<EmptyState title="No candidates recorded yet" />} />
          </section>

          {lineage.data.deadEnds.length > 0 && (
            <section className="overview-section" aria-labelledby="dead-end-heading">
              <h2 id="dead-end-heading">Dead ends</h2>
              <p>Negative results are retained as first-class evidence so a hypothesis family is not re-explored by accident.</p>
              <ul className="artifact-list">
                {lineage.data.deadEnds.map((entry, index) => (
                  <li key={index}>
                    <span className="ui-mono">{entry.candidate_node_id ?? entry.id ?? "unknown"}</span>{" "}
                    <StatusBadge status={entry.outcome ?? "paused"}>{entry.outcome ?? "discarded"}</StatusBadge>
                    <small>{entry.hypothesis_family ?? "unclassified"}{entry.reason ? ` · ${entry.reason}` : ""}</small>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Plan section 15.2: group by scientific hypothesis, not by worker. */}
          {(lineage.data.teams?.teams?.length ?? 0) > 0 && (
            <section className="overview-section" aria-labelledby="teams-heading">
              <h2 id="teams-heading">Research teams</h2>
              <p>Teams are scoped by hypothesis; membership is validated by the scheduler, not proposed by an agent.</p>
              <ul className="artifact-list">
                {lineage.data.teams?.teams?.map((team, index) => (
                  <li key={team.id ?? index}>
                    <span className="ui-mono">{team.id ?? "team"}</span>
                    <small>{team.hypothesis_scope ?? "no declared scope"} · {(team.members ?? []).length} member(s)</small>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Plan section 15.4: a verdict must distinguish exact from partial. */}
          {lineage.data.reproduction.length > 0 && (
            <section className="overview-section" aria-labelledby="repro-heading">
              <h2 id="repro-heading">Reproduction claims</h2>
              <p>A proxy or reduced-scale result is never reported as an exact reproduction.</p>
              <DataTable
                caption="Reproduction claim matrix"
                columns={[
                  { key: "claim", header: "Claim", render: (row) => row.claim_id ?? "unknown", mono: true },
                  { key: "verdict", header: "Verdict", render: (row) => <StatusBadge status={row.verdict === "exact_reproduction" ? "success" : row.verdict?.includes("blocked") ? "danger" : "warning"}>{(row.verdict ?? "not attempted").replaceAll("_", " ")}</StatusBadge> },
                  { key: "observed", header: "Observed", render: (row) => Object.entries(row.observed_values ?? {}).map(([key, value]) => `${key}=${value}`).join(", ") || "—", mono: true },
                  { key: "deviations", header: "Deviations", render: (row) => (row.deviations ?? []).length || "—" },
                ]}
                rows={lineage.data.reproduction}
                rowKey={(row) => row.claim_id ?? Math.random().toString(36)}
              />
            </section>
          )}

          {/* Plan section 15.5: an unattended run must show what it was authorized to spend. */}
          {lineage.data.authorization && (
            <section className="overview-section" aria-labelledby="lease-heading">
              <h2 id="lease-heading">Authorization lease</h2>
              <p>
                Unattended execution is pre-authorized and bounded.{" "}
                <StatusBadge status={lineage.data.authorization.expired ? "danger" : "success"}>
                  {lineage.data.authorization.expired ? "expired" : "valid"}
                </StatusBadge>
              </p>
              <dl className="unit-summary">
                <div><dt>Config hash</dt><dd className="ui-mono">{lineage.data.authorization.configSha256.slice(0, 16)}…</dd></div>
                <div><dt>Approved by</dt><dd>{lineage.data.authorization.approvedBy ?? "—"}</dd></div>
                <div><dt>Expires</dt><dd>{lineage.data.authorization.expiresAt ? new Date(lineage.data.authorization.expiresAt).toLocaleString() : "—"}</dd></div>
                <div><dt>Network policy</dt><dd>{lineage.data.authorization.networkPolicy ?? "—"}{lineage.data.authorization.allowedHosts.length > 0 ? ` (${lineage.data.authorization.allowedHosts.join(", ")})` : ""}</dd></div>
                <div><dt>Allowed secret names</dt><dd>{lineage.data.authorization.allowedSecretNames.join(", ") || "none"}</dd></div>
                {Object.entries(lineage.data.authorization.limits).map(([key, value]) => (
                  <div key={key}><dt>{key.replaceAll("_", " ")}</dt><dd>{value.toLocaleString()}</dd></div>
                ))}
              </dl>
            </section>
          )}
        </>
      )}

      {(compute.data?.length ?? 0) > 0 && (
        <section className="overview-section" aria-labelledby="compute-heading">
          <h2 id="compute-heading">Remote compute</h2>
          <p>Provider-neutral job references. Credentials and provider-private handle contents are never exposed.</p>
          <DataTable
            caption="Remote compute jobs"
            columns={[
              { key: "study", header: "Study", render: (job) => job.studyId, mono: true },
              { key: "adapter", header: "Backend", render: (job) => job.adapterId },
              { key: "job", header: "Durable job id", render: (job) => job.jobId, mono: true },
              { key: "submitted", header: "Submitted", render: (job) => new Date(job.submittedAt).toLocaleString() },
            ]}
            rows={compute.data ?? []}
            rowKey={(job) => `${job.adapterId}:${job.jobId}`}
          />
        </section>
      )}
    </div>
  );
}
