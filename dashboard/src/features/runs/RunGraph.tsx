import { Fragment, useMemo } from "react";
import type { GraphNode } from "./graph-model";
import { EmptyState, StatusBadge, toStatus } from "../../components/ui";

/**
 * A topologically ordered, keyboard-navigable flow. The visual spine makes
 * sequencing explicit while grouped loop/foreach stages keep large fan-outs
 * readable instead of turning the page into an unusable canvas.
 */
export function RunGraph({ nodes, selected, onSelect, hideSettled, phases, selectedPhase }: {
  nodes: GraphNode[]; selected?: string; onSelect: (id: string) => void; hideSettled?: boolean;
  phases?: Array<{ id: string; title: string; description?: string }>;
  selectedPhase?: string;
}) {
  const lanes = useMemo(() => {
    let visible = hideSettled ? nodes.filter((node) => !["succeeded", "skipped"].includes(node.status)) : nodes;
    if (selectedPhase) visible = visible.filter((node) => node.phase === selectedPhase);
    const ordered = (phases ?? []).filter((phase) => !selectedPhase || phase.id === selectedPhase);
    const phaseIds = new Set(ordered.map((phase) => phase.id));
    const laneDefs = [...ordered];
    for (const node of visible) {
      if (node.phase && !phaseIds.has(node.phase)) {
        laneDefs.push({ id: node.phase, title: node.phase.replaceAll("_", " ") });
        phaseIds.add(node.phase);
      }
    }
    if (visible.some((node) => !node.phase)) laneDefs.push({ id: "__unassigned", title: "Other units" });
    return laneDefs.map((phase) => {
      const members = visible.filter((node) => phase.id === "__unassigned" ? !node.phase : node.phase === phase.id);
      const groups = new Map<string, GraphNode[]>();
      for (const node of members) {
        const key = node.group ?? node.id;
        groups.set(key, [...(groups.get(key) ?? []), node]);
      }
      return { ...phase, groups: [...groups.entries()] };
    }).filter((lane) => lane.groups.length > 0);
  }, [nodes, hideSettled, phases, selectedPhase]);

  if (lanes.length === 0) return <EmptyState title="No units match this filter" hint="Clear the phase or settled-unit filter." />;

  return (
    <div className="run-phase-lanes" aria-label="Workflow units grouped by phase">
      {lanes.map((lane, laneIndex) => (
        <Fragment key={lane.id}>
          {laneIndex > 0 && <div className="run-phase-lane-connector" aria-hidden="true">↓</div>}
          <section className="run-phase-lane" aria-labelledby={`phase-lane-${lane.id}`}>
            <header><h3 id={`phase-lane-${lane.id}`}>{lane.title}</h3>{lane.description && <p>{lane.description}</p>}</header>
            <ol className="run-graph-flow">{lane.groups.map(([group, members], index) => (
              <Fragment key={group}>
                {index > 0 && <li className="run-graph-connector" aria-hidden="true">↓</li>}
                <li className="run-graph-stage">
                  {members.length > 1 ? (
                    <details open={members.some((node) => node.id === selected)}>
                      <summary><span>{group}</span><StatusBadge status={aggregate(members)}>{summarize(members)}</StatusBadge></summary>
                      <ul>{members.map((node) => <li key={node.id}>{renderNode(node, selected, onSelect)}</li>)}</ul>
                    </details>
                  ) : renderNode(members[0], selected, onSelect)}
                </li>
              </Fragment>
            ))}</ol>
          </section>
        </Fragment>
      ))}
    </div>
  );
}

function renderNode(node: GraphNode, selected: string | undefined, onSelect: (id: string) => void) {
  return (
    <button type="button" aria-pressed={node.id === selected} onClick={() => onSelect(node.id)} className={node.historical ? "run-node run-node-historical" : "run-node"}>
      <span className="run-node-title"><span>{node.id}</span><StatusBadge status={node.status}>{node.status.replaceAll("_", " ")}</StatusBadge></span>
      <span className="run-model-badges">
        {node.actualRuntime ?? node.requestedRuntime ? <small className="run-runtime-badge">{node.actualRuntime ?? node.requestedRuntime}</small> : null}
        {node.actualModel ?? node.requestedModel ? <small className="run-model-badge">{node.actualModel ?? node.requestedModel}</small> : null}
        {node.actualModelReasoningEffort ?? node.requestedModelReasoningEffort ? <small className="run-effort-badge">{node.actualModelReasoningEffort ?? node.requestedModelReasoningEffort} effort</small> : null}
      </span>
      <small className="run-node-attempt">attempt {node.attempts}{node.rounds ? ` · round ${node.rounds}` : ""}</small>
    </button>
  );
}

/** Worst observed status wins, so a group never looks healthier than its members. */
function aggregate(members: GraphNode[]): string {
  const order = ["danger", "warning", "running", "paused", "success", "idle"];
  return members.map((node) => toStatus(node.status)).sort((left, right) => order.indexOf(left) - order.indexOf(right))[0] ?? "idle";
}

function summarize(members: GraphNode[]): string {
  const counts = new Map<string, number>();
  for (const node of members) counts.set(node.status, (counts.get(node.status) ?? 0) + 1);
  return [...counts.entries()].map(([status, count]) => `${count} ${status}`).join(" · ");
}
