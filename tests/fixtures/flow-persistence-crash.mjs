// Execute the production run repository, then let the parent SIGKILL us
// inside its transaction or after commit before acknowledgement.
const [moduleUrl, file, phase] = process.argv.slice(2);
const { openSqliteExecutionStore } = await import(moduleUrl);
const { TransactionalFlowPersistence } = await import(new URL("./transactional-flow-persistence.js", moduleUrl));
const { FlowState } = await import(new URL("./state.js", moduleUrl));
const store = await openSqliteExecutionStore(file);
if (phase === "uncommitted") {
  const transact = store.transaction.bind(store);
  store.transaction = body => transact(tx => {
    const result = body(tx);
    process.send({ phase });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    return result;
  });
}
const repository = new TransactionalFlowPersistence(store);
await repository.save(FlowState.parse({ workflowHash: "workflow", irVersion: 2,
  units: { writer: { status: "succeeded" } }, updatedAt: "initial" }), [{ type: "writer_completed" }]);
process.send({ phase });
setInterval(() => {}, 1000);
