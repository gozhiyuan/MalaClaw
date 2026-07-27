import { useMemo } from "react";
import { EmptyState, StatusBadge, toStatus } from "../../components/ui";

export type TimelineEvent = { ts?: string; type?: string; key?: string; [extra: string]: unknown };
export type TimelineSpan = { id: string; status: string; startedAt: number; endedAt: number; attempts: number };

/**
 * Derive unit spans from the durable event log (plan section 11.3).
 *
 * The engine records unit_started / unit_succeeded / unit_failed rather than
 * durations, so the timeline is reconstructed here. A unit that started but
 * has not settled is left open and clamped to "now", which is what makes a
 * stuck unit visible as the longest bar rather than as no bar at all.
 */
export function buildTimeline(events: TimelineEvent[], now = Date.now()): TimelineSpan[] {
  const open = new Map<string, { startedAt: number; attempts: number }>();
  const spans: TimelineSpan[] = [];
  for (const event of events) {
    const key = typeof event.key === "string" ? event.key : undefined;
    const at = typeof event.ts === "string" ? Date.parse(event.ts) : NaN;
    if (!key || Number.isNaN(at)) continue;
    if (event.type === "unit_started") {
      const previous = open.get(key);
      open.set(key, { startedAt: at, attempts: (previous?.attempts ?? 0) + 1 });
      continue;
    }
    if (["unit_succeeded", "unit_failed", "unit_skipped", "unit_attempt_failed"].includes(String(event.type))) {
      const started = open.get(key);
      if (!started) continue;
      spans.push({ id: key, status: String(event.type).replace("unit_", ""), startedAt: started.startedAt, endedAt: at, attempts: started.attempts });
      if (event.type !== "unit_attempt_failed") open.delete(key);
    }
  }
  for (const [key, started] of open) spans.push({ id: key, status: "running", startedAt: started.startedAt, endedAt: now, attempts: started.attempts });
  return spans.sort((left, right) => left.startedAt - right.startedAt);
}

export function RunTimeline({ events, onSelect, selected }: { events: TimelineEvent[]; onSelect?: (id: string) => void; selected?: string }) {
  const spans = useMemo(() => buildTimeline(events), [events]);
  const bounds = useMemo(() => {
    if (spans.length === 0) return { start: 0, span: 1 };
    const start = Math.min(...spans.map((item) => item.startedAt));
    const end = Math.max(...spans.map((item) => item.endedAt));
    return { start, span: Math.max(end - start, 1) };
  }, [spans]);

  if (spans.length === 0) return <EmptyState title="No timed units yet" hint="The timeline is reconstructed from the durable event log." />;

  return (
    <ol className="run-timeline" aria-label="Run timeline">
      {spans.map((span) => {
        const offset = ((span.startedAt - bounds.start) / bounds.span) * 100;
        const width = Math.max(((span.endedAt - span.startedAt) / bounds.span) * 100, 0.75);
        const seconds = Math.round((span.endedAt - span.startedAt) / 1000);
        return (
          <li key={`${span.id}:${span.startedAt}`} className={span.id === selected ? "run-timeline-row run-timeline-selected" : "run-timeline-row"}>
            <button type="button" onClick={() => onSelect?.(span.id)} aria-label={`${span.id}, ${span.status}, ${seconds} seconds`}>
              <span className="run-timeline-label">{span.id}</span>
              <span className="run-timeline-track">
                <span className={`run-timeline-bar ui-badge-${toStatus(span.status)}`} style={{ marginInlineStart: `${offset}%`, inlineSize: `${width}%` }} />
              </span>
              <span className="run-timeline-meta"><StatusBadge status={span.status}>{seconds}s</StatusBadge></span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
