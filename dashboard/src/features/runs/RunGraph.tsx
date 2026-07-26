import { useMemo } from "react";
import type { GraphNode } from "./graph-model";
import { EmptyState, StatusBadge, toStatus } from "../../components/ui";

/**
 * Grouped run graph (plan section 11.2).
 *
 * Deliberately a grouped, keyboard-navigable list rather than a canvas: a
 * flow can carry thousands of foreach items, and a DOM/SVG node per item stops
 * being navigable long before it stops rendering. Grouping by declared stage
 * keeps the structure legible and screen-reader addressable, and aggregation
 * handles fan-out that would otherwise be unreadable.
 */
export function RunGraph({ nodes, selected, onSelect, hideSettled }: {
  nodes: GraphNode[]; selected?: string; onSelect: (id: string) => void; hideSettled?: boolean;
}) {
  const groups = useMemo(() => {
    const visible = hideSettled ? nodes.filter((node) => !["succeeded", "skipped"].includes(node.status)) : nodes;
    const map = new Map<string, GraphNode[]>();
    for (const node of visible) {
      const key = node.group ?? node.id;
      map.set(key, [...(map.get(key) ?? []), node]);
    }
    return [...map.entries()];
  }, [nodes, hideSettled]);

  if (groups.length === 0) return <EmptyState title="No units match this filter" hint="Clear the filter to see settled units." />;

  return (
    <ul className="run-graph" aria-label="Run units">
      {groups.map(([group, members]) => (
        <li key={group}>
          {members.length > 1 ? (
            <details open={members.some((node) => node.id === selected)}>
              <summary>
                {group}
                {/* Aggregate the fan-out so 1,000 items stay one readable row. */}
                <StatusBadge status={aggregate(members)}>{summarize(members)}</StatusBadge>
              </summary>
              <ul>{members.map((node) => <li key={node.id}>{renderNode(node, selected, onSelect)}</li>)}</ul>
            </details>
          ) : renderNode(members[0], selected, onSelect)}
        </li>
      ))}
    </ul>
  );
}

function renderNode(node: GraphNode, selected: string | undefined, onSelect: (id: string) => void) {
  return (
    <button type="button" aria-pressed={node.id === selected} onClick={() => onSelect(node.id)} className={node.historical ? "run-node run-node-historical" : "run-node"}>
      <span>{node.id}</span>
      <StatusBadge status={node.status}>{node.status.replaceAll("_", " ")}</StatusBadge>
      <small>attempt {node.attempts}{node.rounds ? ` · round ${node.rounds}` : ""}</small>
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
