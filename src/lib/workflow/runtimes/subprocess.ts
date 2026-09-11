import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

export type SubprocessOptions = {
  bin: string;
  args: string[];
  cwd: string;
  /** Written to the child's stdin, then stdin is closed. */
  stdinText?: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
  /** Combined stdout+stderr is always written here. */
  logPath: string;
  /** A confirmed operator cancellation. */
  abortSignal?: AbortSignal;
};

export type SubprocessResult = {
  code: number | null;
  /** Combined stdout+stderr. */
  output: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
};

/** Spawn a headless worker process: no shell interpolation, combined output
 *  captured to the log file, terminated on timeout. Shared by all CLI-backed
 *  worker runtimes. */
/** How long a worker gets to exit on SIGTERM before it is killed. */
const KILL_GRACE_MS = 5_000;
/** How long a worker's output may keep arriving after the worker itself has
 * exited. Long enough for an ordinary flush, short enough that a descendant
 * holding the pipes open cannot stall the run. */
const DRAIN_GRACE_MS = 2_000;
/** POSIX lets a worker lead its own process group, and that is the only handle
 * the engine has on what the worker STARTS. Signalling the child alone leaves
 * its descendants running — a build toolchain, a spawned helper — and one of
 * them writing into a task workspace while the engine validates a diff or
 * commits it is a race with no bound on it. Windows has no process groups in
 * this sense, so there the child is signalled directly and the descendant
 * problem stands. */
const GROUP_SIGNALS = process.platform !== "win32";
export async function runSubprocess(opts: SubprocessOptions): Promise<SubprocessResult> {
  await fs.mkdir(path.dirname(opts.logPath), { recursive: true });

  return new Promise((resolve) => {
    const child = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: [opts.stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      // The worker becomes a process-group leader, so `terminate` below reaches
      // everything it started rather than only the process this engine can see.
      detached: GROUP_SIGNALS,
    });

    /** Signal the worker AND everything it started.
     *
     * A negative pid addresses the group. It throws once the group is gone,
     * which is the ordinary case on a second escalation, so the failure is not
     * an error — there is nothing left to signal. */
    const terminate = (signal: NodeJS.Signals): void => {
      try {
        if (GROUP_SIGNALS && child.pid !== undefined) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        /* already gone */
      }
    };

    const chunks: Buffer[] = [];
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let escalate: NodeJS.Timeout | undefined;
    let giveUp: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    let abort: (() => void) | undefined;
    let stopping = false;
    const finish = async (result: SubprocessResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      if (giveUp) clearTimeout(giveUp);
      if (drain) clearTimeout(drain);
      if (abort) opts.abortSignal?.removeEventListener("abort", abort);
      await fs.writeFile(opts.logPath, result.output, "utf-8").catch(() => {});
      resolve(result);
    };

    /** Stop the worker and do not resolve until it is actually gone.
     *
     * Resolving on SIGTERM alone returns while the process may still be
     * running: the engine then commits or discards a task workspace, releases
     * the lease and starts a retry, all with a live writer still holding the
     * directory. A process that ignores SIGTERM is escalated to SIGKILL, and
     * the promise settles on `close` — the only event that means it stopped.
     * The final fallback resolves anyway rather than hanging the run forever,
     * and says so in the output. */
    const stop = (result: Omit<SubprocessResult, "output">) => {
      // The ordinary close handler must not win the race and report a normal
      // exit: this process is being stopped, and why it stopped is the part
      // the engine acts on.
      stopping = true;
      const output = () => Buffer.concat(chunks).toString("utf-8");
      if (child.exitCode !== null || child.signalCode !== null) {
        void finish({ ...result, output: output() });
        return;
      }
      child.once("close", () => {
        if (escalate) clearTimeout(escalate);
        if (giveUp) clearTimeout(giveUp);
        void finish({ ...result, output: output() });
      });
      terminate("SIGTERM");
      escalate = setTimeout(() => {
        // Politeness has a deadline. Beyond it the process is not shutting
        // down, and the engine must not act on a workspace it still holds.
        terminate("SIGKILL");
      }, KILL_GRACE_MS);
      giveUp = setTimeout(() => {
        void finish({
          ...result,
          output: `${output()}\n[runtime] the worker did not exit after SIGTERM and SIGKILL; ` +
            `its workspace may still be in use.`,
        });
      }, KILL_GRACE_MS * 2);
    };

    timer = setTimeout(() => {
      stop({ code: null, timedOut: true, aborted: false });
    }, opts.timeoutMs);

    abort = () => {
      stop({ code: null, timedOut: false, aborted: true });
    };
    if (opts.abortSignal?.aborted) abort();
    else opts.abortSignal?.addEventListener("abort", abort, { once: true });

    if (opts.stdinText !== undefined && child.stdin) {
      child.stdin.write(opts.stdinText);
      child.stdin.end();
    }
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (err) => {
      void finish({ code: null, output: "", timedOut: false, aborted: false, spawnError: err.message });
    });
    child.on("close", (code) => {
      if (stopping) return;
      void finish({
        code,
        output: Buffer.concat(chunks).toString("utf-8"),
        timedOut: false,
        aborted: false,
      });
    });

    // `close` fires when the worker exited AND every holder of its stdout and
    // stderr has let go. A worker that leaves a descendant behind — a build
    // toolchain, a spawned helper — leaves those pipes open, and the engine
    // then waits on a process that finished minutes ago. One flagship dry run
    // sat for a quarter of an hour on exactly that, with the worker gone and
    // two pipe handles still registered.
    //
    // `exit` is the fact that matters: the worker itself is done. Its output
    // is given a short grace period to drain, and then this settles on what
    // arrived rather than on a promise the descendant controls.
    child.on("exit", (code, signal) => {
      if (settled || stopping) return;
      drain = setTimeout(() => {
        if (settled) return;
        // Something the worker started is still holding its pipes. Reporting
        // that and moving on — which is what this did — hands the engine a
        // workspace with a live writer in it, and the next thing the engine
        // does is validate a diff and commit it. The group is killed FIRST, so
        // by the time this settles nothing the worker started is still able to
        // write.
        terminate("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        void finish({
          code: code ?? null,
          output: `${Buffer.concat(chunks).toString("utf-8")}\n` +
            `[runtime] the worker exited${signal ? ` on ${signal}` : ""} but left its output open; ` +
            `${GROUP_SIGNALS
              ? "its process group was terminated before the workspace was released."
              : "a process it started may still be running."}`,
          timedOut: false,
          aborted: false,
        });
      }, DRAIN_GRACE_MS);
    });
  });
}
