import { watch, type FSWatcher } from "chokidar";
import path from "node:path";
import { broadcast } from "./ws.js";
import { dashboardProjectDir } from "./services/project-registry.js";

let watcher: FSWatcher | null = null;

/** Watch the one local workspace served by this dashboard instance. */
export async function startWatcher(): Promise<FSWatcher> {
  const projectDir = dashboardProjectDir();
  watcher = watch([
    path.join(projectDir, "malaclaw.yaml"),
    path.join(projectDir, ".malaclaw", "state.json"),
    path.join(projectDir, ".malaclaw", "events.jsonl"),
  ], { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 300 } });
  watcher.on("change", (filePath) => {
    broadcast({ type: filePath.endsWith("malaclaw.yaml") ? "manifest:changed" : "flow:changed", projectDir });
  });
  return watcher;
}

export async function stopWatcher(): Promise<void> {
  if (watcher) await watcher.close();
  watcher = null;
}
