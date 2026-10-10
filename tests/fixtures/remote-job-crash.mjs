// Kill the actual public coordinator after its persistence callback returns,
// before RemoteJobRuntime can launch collect. No detached provider process is
// left alive: the fake submit adapter already exited normally.
const [engineUrl, workspaceDir, encodedWorkflow, phase] = process.argv.slice(2);
const { runFlow, recoverOrphanedFlow, resumeFlow } = await import(engineUrl);
const { RemoteJobRuntime } = await import(new URL('./runtimes/remote-job.js', engineUrl));
const { WorkflowDef } = await import(new URL('../schema.js', engineUrl));
class CrashAfterReceipt extends RemoteJobRuntime {
  async runStage(req) {
    const persist = req.persistRemoteJob;
    return super.runStage({ ...req, persistRemoteJob: async handle => {
      if (!persist) throw Error('public engine did not supply persistence');
      await persist(handle);
      process.kill(process.pid, 'SIGKILL');
    } });
  }
}
const workflow = WorkflowDef.parse(JSON.parse(encodedWorkflow));
if (phase === 'unknown') {
  class CrashWithUnknownSubmission extends RemoteJobRuntime {
    async runStage(req) {
      await super.runStage(req);
      process.kill(process.pid, 'SIGKILL');
    }
  }
  await runFlow({ workspaceDir, workflow, runtime: new CrashWithUnknownSubmission() });
} else if (phase === 'resume' || phase === 'resume-uncertain') {
  await recoverOrphanedFlow(workspaceDir);
  await resumeFlow(workspaceDir);
  const state = await runFlow({ workspaceDir, workflow, runtime: new RemoteJobRuntime() });
  const expected = phase === 'resume-uncertain' ? 'failed' : 'completed';
  if (state.status !== expected) throw Error(`Recovered flow stopped as ${state.status}`);
  if (phase === 'resume-uncertain' && !state.units.gpu.remoteSubmissionIntent) throw Error('Uncertain intent was discarded');
  process.stdout.write(expected);
} else {
  await runFlow({ workspaceDir, workflow, runtime: new CrashAfterReceipt() });
}
