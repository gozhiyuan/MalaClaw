export type GraphUnit = { id: string; status: string; attempts: number; rounds?: number; requestedRuntime?: string; actualRuntime?: string; lastError?: string };
export type GraphNode = GraphUnit & { group?: string; historical: boolean };

/** Stable, dependency-free graph projection. Loop/foreach instance keys remain
 * visible but group under their declared top-level stage for keyboard readers. */
export function buildGraphModel(units: GraphUnit[]): GraphNode[] {
  return units.map((unit) => {
    const loop = unit.id.match(/^(.+)-r\d+-/);
    const foreach = unit.id.includes(".") ? unit.id.split(".")[0] : undefined;
    return { ...unit, group: loop?.[1] ?? foreach, historical: unit.status === "skipped" && unit.attempts === 0 };
  }).sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }));
}
