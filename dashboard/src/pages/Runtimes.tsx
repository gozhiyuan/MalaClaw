import { useHealth, useUsage } from "../hooks/useApi";
import { DataTable, EmptyState, ErrorState, MetricCard, Skeleton, StatusBadge } from "../components/ui";

type HealthRow = { id: string; label: string; status: string; detail?: string };

/**
 * Runtime health (plan section 6). This is a read-only projection: the
 * dashboard reports what the local runtime registry and usage records already
 * say, and never probes a provider on the operator's behalf.
 */
export function Runtimes() {
  const health = useHealth();
  const usage = useUsage();

  if (health.isLoading) return <Skeleton rows={5} label="Loading runtime status" />;
  if (health.isError) return <ErrorState title="Could not load runtime status" error={health.error} onRetry={() => health.refetch()} />;

  const raw = health.data as unknown;
  const rows: HealthRow[] = Array.isArray(raw)
    ? (raw as HealthRow[])
    : Object.entries((raw ?? {}) as Record<string, unknown>).map(([id, value]) => {
      const record = (value && typeof value === "object" ? value : {}) as { status?: string; detail?: string; ok?: boolean };
      return { id, label: id, status: record.status ?? (record.ok === false ? "failed" : record.ok === true ? "completed" : "idle"), detail: record.detail };
    });

  return (
    <div>
      <div className="page-intro">
        <div>
          <h1 className="page-title">Runtimes</h1>
          <p>Local runtime and provider health as recorded by this control plane.</p>
        </div>
      </div>

      <section className="overview-section metric-row" aria-label="Recorded usage">
        <MetricCard label="Recorded tokens" value={((usage.data?.input_tokens ?? 0) + (usage.data?.output_tokens ?? 0)).toLocaleString()} source="local usage records" precision="observed" />
        <MetricCard label="Observed cost" value={usage.data?.total_cost !== undefined ? `$${usage.data.total_cost.toFixed(2)}` : "—"} source="local usage records" precision="observed" />
      </section>

      <section className="overview-section" aria-labelledby="runtime-health">
        <h2 id="runtime-health">Health</h2>
        <DataTable
          caption="Runtime health"
          columns={[
            { key: "label", header: "Runtime", render: (row) => row.label },
            { key: "status", header: "Status", render: (row) => <StatusBadge status={row.status}>{row.status}</StatusBadge> },
            { key: "detail", header: "Detail", render: (row) => row.detail ?? "—" },
          ]}
          rows={rows}
          rowKey={(row) => row.id}
          empty={<EmptyState title="No runtime health has been recorded" hint="Run a flow, or check runtime configuration in Settings." />}
        />
      </section>
    </div>
  );
}
