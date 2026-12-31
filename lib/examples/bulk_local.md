# Signed folder creates on redb

Related to [#3423](https://github.com/ontola/atomic-server/issues/3423).
Run from the workspace root. Point `TMPDIR` at a writable directory on the
filesystem you want to measure. Each size gets its own temporary store.

```sh
cargo build --locked -p atomic_lib --example bulk_local --no-default-features --features db-redb,iroh
for run in 1 2 3; do target/debug/examples/bulk_local; done
cargo test --locked -p atomic_lib --example bulk_local --no-default-features --features db-redb,iroh
```

The defaults are 1,000 and 10,000. Supply positive counts as arguments to
change them. Use the same profile, filesystem, machine and counts on both
revisions when evaluating an optimization. Record the Rust version and
storage configuration. The issue's older cumulative checkpoints and machine
are different. Avoid timing assertions in CI.

Each loop builds and signs one named Folder under a private drive and awaits
`AtomicNode::apply_local_commit` before starting the next. Signature, rights,
schema, constraints and indexing are enabled. Timestamp validation is off as
in the reproducer. Total wall time includes bookkeeping and one final flush.
Apply percentiles are nearest ranks within that run. Setup, initial flush,
live checks, close, reopen and repeated checks are outside the timer.
The checks cover the parent index, folder class and name, snapshot presence
and exactly one decoded active-signer outbox entry per expected subject.
The parsed genesis must match the subject and signer. Signature validation
runs on apply. These checks do not reverify signatures on disk or inspect
undecodable raw rows. Reopening reuses the in-memory
agent. This measures local storage only. It does not exercise key recovery,
power loss, transport, remote acceptance or independent replication.

## Why there is no buffered throughput figure

The node checks the active signer and uses a local-write Db handle. The
commit validation path runs before Db adds the outbox operation to the
transaction with the resource changes, snapshot and indexes. With a delivery
record, Db requests a durable batch. Redb uses immediate durability and quick
repair for this transaction. A small final flush time therefore tells us
little about the cost of persistence inside apply.

The example test opens a batch on a disposable store after a successful
create. The compressed store and redb both guard against durable writes
during buffering. A second node sharing the Db encounters the same rejection.
The buffer belongs to the backend, so ordinary buffered operations can also
be collected by another caller's batch. Do not wrap a local import in
`begin_batch` / `commit_batch`. Bypassing the outbox would change the work.

Treat the loop as individually acknowledged creates. Keep the signed input
and subject for each item. On error, stop and reconcile the successful prefix
and the uncertain item against persisted state and delivery records before
resuming. The test retries the same signed inputs only after a known rejection
and a reopen showing absence from resources, snapshots, the parent query
and the decoded signer queue. An arbitrary I/O error can leave an uncertain
outcome. A missing queue entry alone can also mean it was drained. Generating
a fresh identity risks a duplicate. There is no import-wide rollback here.
