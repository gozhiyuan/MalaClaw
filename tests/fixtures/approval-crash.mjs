const [moduleUrl, file, root, phase, generation] = process.argv.slice(2);
const { openSqliteExecutionStore } = await import(moduleUrl);
const { ArtifactRevisions } = await import(new URL("./artifact-revisions.js", moduleUrl));
const { TransactionalApprovals } = await import(new URL("./transactional-approvals.js", moduleUrl));
const store = await openSqliteExecutionStore(file);
if (phase === "uncommitted") {
  const transact = store.transaction.bind(store);
  store.transaction = body => transact(tx => {
    let decided = false;
    const result = body(new Proxy(tx, { get(target, key) {
      if (key === "append") return (stream, eventKey, value) => {
        if (value.type === "accepted_review_decided") decided = true;
        return target.append(stream, eventKey, value);
      };
      return Reflect.get(target, key);
    } }));
    if (decided) {
      process.send({ phase });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return result;
  });
}
const service = new TransactionalApprovals(store, new ArtifactRevisions(`${root}/objects`), root);
await service.decide("review-one", 1, Number(generation), { outcome: "approve" });
process.send({ phase });
setInterval(() => {}, 1000);
