// Real process boundary: the parent kills us either inside a transaction or
// after durable commit but before a hypothetical completion acknowledgement.
import path from "node:path";
const [moduleUrl, file, phase, objectRoot] = process.argv.slice(2);
const { openSqliteExecutionStore } = await import(moduleUrl);
const store = await openSqliteExecutionStore(file);
const changes = tx => {
  tx.put("artifact_refs", "paper", 0, { digest: "accepted-content" });
  tx.put("acceptance_receipts", "invocation", 0, { accepted: true });
  tx.append("events", "run", { type: "accepted" });
};
if (phase === "cycle_accepted") {
  const { ArtifactRevisions } = await import(new URL("./artifact-revisions.js", moduleUrl));
  const { beginTransaction, commitTransaction } = await import(new URL("./contract-cycle.js", moduleUrl));
  const { ScriptRuntime } = await import(new URL("./runtimes/script.js", moduleUrl));
  const { runValidators } = await import(new URL("./validators.js", moduleUrl));
  const unit = { unitKey: "writer", reads: ["input.txt"], writes: ["paper.json"], owns: [], outputs: ["paper.json"] };
  const root = path.dirname(file);
  const result = await beginTransaction(root, unit, { invocationId: "one", snapshotId: "input/prompt identity",
    owner: "child", objective: "write", strategy: "fixture", attempt: 1,
    acceptedBackend: { store, revisions: new ArtifactRevisions(objectRoot), effect: "isolated" } });
  if (!result.started) throw new Error(result.detail);
  const transaction = result.transaction;
  const run = await new ScriptRuntime().runStage({ workspaceDir: root, taskWorkspaceRoot: transaction.workspace.root,
    unitKey: "writer", owner: "child", instructions: "fixture", outputs: unit.outputs, timeoutMs: 5000,
    command: { cmd: process.execPath, args: ["-e", "const fs=require('fs');fs.writeFileSync('paper.json',JSON.stringify({body:fs.readFileSync('input.txt','utf8')}));"] } });
  if (run.outcome !== "success" || !(await runValidators(["required_output_exists", "json_parseable"], unit.outputs, transaction.workspace.root)).pass)
    throw new Error("Fixture validation failed");
  const commit = await commitTransaction(root, transaction);
  if (commit.violation) throw new Error(commit.violation);
  process.send({ phase, taskRoot: transaction.workspace.root });
  setInterval(() => {}, 1000);
} else if (phase === "acceptance_committed") {
  const { ArtifactRevisions } = await import(new URL("./artifact-revisions.js", moduleUrl));
  const { ArtifactAcceptance } = await import(new URL("./artifact-acceptance.js", moduleUrl));
  const revisions = new ArtifactRevisions(objectRoot);
  const blob = await revisions.stage(Buffer.from("verified output"));
  const ticket = store.transaction(tx => ({ attempt: tx.get("attempts", "one").value, lease: tx.get("leases", "unit").value }));
  await new ArtifactAcceptance(store, revisions, () => 1002).accept(ticket,
    [{ path: "paper.tex", previous_revision: 0, blob }], { unitKey: "unit", reads: [], writes: ["paper.tex"], owns: [] });
  process.send({ phase });
  setInterval(() => {}, 1000);
} else if (phase === "uncommitted") {
  store.transaction(tx => {
    changes(tx);
    process.send({ phase });
    // A test-only process stall while the SQL transaction is open. No timers
    // or filesystem writes stand in for an actual abrupt process exit.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  });
} else {
  store.transaction(changes);
  process.send({ phase });
  setInterval(() => {}, 1000);
}
