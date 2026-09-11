import fs from "node:fs/promises";
import path from "node:path";

export type StopCondition = {
  metric: string;
  op: ">=" | ">" | "<=" | "<" | "==";
  threshold: number;
};

const EXPRESSION = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(>=|<=|==|>|<)\s*(-?\d+(?:\.\d+)?)\s*$/;

/** `stop_when` grammar: `<metric> <op> <number>`. Returns null for anything
 *  else — semantic validation rejects unparseable expressions up front. */
export function parseStopCondition(expression: string): StopCondition | null {
  const match = EXPRESSION.exec(expression);
  if (!match) return null;
  return {
    metric: match[1],
    op: match[2] as StopCondition["op"],
    threshold: Number(match[3]),
  };
}

export type StopEvaluation = {
  met: boolean;
  current?: number;
};

/** Evaluate a stop condition against `reports/metrics.json` — a flat JSON
 *  object of numeric metrics written by whichever stage measures quality.
 *  A missing file, metric, or non-numeric value means NOT met (the loop
 *  keeps going until its round cap). */
export async function evaluateStopCondition(
  workspaceDir: string,
  expression: string,
  /** Values the engine has already ingested this run, keyed by metric.
   *
   * Consulted FIRST. A stop condition that can only read a file the domain
   * layer writes cannot see the observation store the kernel owns, so a loop
   * measured through `writes_observations` ran to its round cap with the
   * engine holding the very number the condition asks about. The file remains
   * the fallback, so v1 manifests keep working unchanged. */
  observed?: Record<string, number>,
): Promise<StopEvaluation> {
  const condition = parseStopCondition(expression);
  if (!condition) return { met: false };

  const ingested = observed?.[condition.metric];
  if (typeof ingested === "number" && !Number.isNaN(ingested)) {
    return { met: compare(condition, ingested), current: ingested };
  }

  let metrics: Record<string, unknown>;
  try {
    const raw = await fs.readFile(path.join(workspaceDir, "reports", "metrics.json"), "utf-8");
    metrics = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { met: false };
  }

  const value = metrics[condition.metric];
  if (typeof value !== "number" || Number.isNaN(value)) return { met: false };

  return { met: compare(condition, value), current: value };
}

function compare(condition: { op: string; threshold: number }, value: number): boolean {
  return condition.op === ">=" ? value >= condition.threshold :
    condition.op === ">" ? value > condition.threshold :
    condition.op === "<=" ? value <= condition.threshold :
    condition.op === "<" ? value < condition.threshold :
    value === condition.threshold;
}
