import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import type { FlowPersistence } from "./flow-persistence.js";

type Scope = { root: string; repository: FlowPersistence; active: boolean };
const scopes = new AsyncLocalStorage<Scope>();
const fileRepositories = new WeakSet<FlowPersistence>();

function workspaceIdentity(workspaceDir: string): string {
  let candidate = path.resolve(workspaceDir);
  const missing: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(candidate), ...missing); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      missing.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

/** Only the actual file repository factory registers here. This is an
 * integration guard, not a security boundary against arbitrary in-process JS. */
export function registerFileFlowPersistence(repository: FlowPersistence): FlowPersistence {
  fileRepositories.add(repository);
  return repository;
}

/** Propagate one run/control authority through asynchronous service calls.
 * Internal qualification seam, not backend selection or a second scheduler.
 * A scope never closes its caller-owned repository/store. */
export async function withFlowPersistence<T>(workspaceDir: string, repository: FlowPersistence,
  body: () => T | Promise<T>): Promise<T> {
  const root = workspaceIdentity(workspaceDir);
  const parent = scopes.getStore();
  if (parent && !parent.active) throw new Error("Flow persistence scope has ended");
  if (parent?.root === root) {
    if (parent.repository !== repository) throw new Error("Cannot switch persistence authority within an active flow scope");
    return body();
  }
  const scope: Scope = { root, repository, active: true };
  return scopes.run(scope, async () => {
    try { return await body(); }
    finally { scope.active = false; }
  });
}

/** A foreign workspace or late callback must fail, never silently fall back
 * to files and create a mixed-authority run. Explicit nested scopes may operate
 * on another workspace and restore their parent's authority on return. */
export function scopedFlowPersistence(workspaceDir: string): FlowPersistence | undefined {
  const scope = scopes.getStore();
  if (!scope) return undefined;
  if (!scope.active) throw new Error("Flow persistence scope has ended");
  if (scope.root !== workspaceIdentity(workspaceDir)) throw new Error("Workspace does not match the active flow persistence scope");
  return scope.repository;
}

/** Legacy scheduler/operator mutations still own file attempt/artifact state.
 * Refuse partial SQL activation until ALL execution services use one backend. */
export function assertFileFlowExecution(workspaceDir: string): void {
  const repository = scopedFlowPersistence(workspaceDir);
  if (repository && !fileRepositories.has(repository))
    throw new Error("Whole-engine transactional execution is not activated; mixed persistence authority refused");
}
