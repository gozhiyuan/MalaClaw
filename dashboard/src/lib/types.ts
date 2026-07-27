export type OverviewProject = {
  id: string;
  name: string;
  projectDir: string;
};

export type OverviewRun = {
  projectId: string;
  status: string;
  totalUnits: number;
  runningUnits: number;
  failedUnits: number;
  pendingApprovals: number;
  blockers: number;
};

/** Stable, deliberately small operator-cockpit snapshot. */
export type Overview = {
  version: 1;
  generatedAt: string;
  projects: OverviewProject[];
  activeRuns: OverviewRun[];
  attentionRuns: OverviewRun[];
};

export type WsEvent = { type: "manifest:changed" | "flow:changed"; projectDir: string };
