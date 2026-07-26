type Metric = { label: string; value: number; source: string };

export function MetricStrip({ metrics }: { metrics: Metric[] }) {
  return (
    <section className="metric-strip" aria-label="Operator summary">
      {metrics.map((metric) => (
        <div className="metric-card" key={metric.label}>
          <span className="metric-label">{metric.label}</span>
          <strong className="metric-value">{metric.value}</strong>
          <span className="metric-source">{metric.source}</span>
        </div>
      ))}
    </section>
  );
}
