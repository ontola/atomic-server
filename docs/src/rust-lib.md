{{#title atomic_lib: local-first data engine}}
# atomic_lib: local-first data engine

`atomic_lib` is the library and product boundary for local-first resource
storage, identity, permissions, queries, search, and synchronization. It powers
`atomic-server`, `atomic-cli`, the WASM build inside the web app and the
[Flutter SDK](flutter.md). Its application API provides:

- A persistent local store (redb on native, OPFS in the browser through WASM) and an in-memory store
- Agents, `atomic:` identifiers and signing
- Loro CRDT documents per Resource, with history
- Commit validation and processing
- The transport-agnostic [sync engine](sync.md), with WebSocket and Iroh peer transports behind feature flags
- Full-text search index

`AtomicNode`, inside `atomic_lib::runtime`, is a convenience facade for selected
operations, including local saves with outbox delivery, query/search, and commit
ingestion policies. The crate remains the component boundary.

On a native node, `AtomicNode::save_locally` records the resource change and
the signing agent’s outbox entry in the same database transaction. A successful
save on file-backed redb can be reopened and delivered after process exit.
Each queued save waits for disk synchronization, so rapid sequential saves pay
that latency on every call. In a local test on an Apple M1 Pro, 50 sequential
`save_locally` calls renaming one resource on file-backed redb took a median
of 8.9 ms per save (95th percentile 10.9 ms).

Delivery has its own acknowledgement. For example, if you delete a resource
while its previous edit is being sent, the signed delete stays queued for
delivery after the edit’s acknowledgement arrives.

An application-supplied `KvStore` must make `apply_durable_batch` atomic and
durable on success. Its default implementation calls `apply_batch`, then
`flush`. Backends that buffer writes must implement the method so a queued
save either commits durably or returns an error. A caller that encounters an
open bulk-write batch can retry its save after that batch closes.

`AtomicNode::open_with_store` opens a node over your own storage backend.
Existing first-party adapters still use `atomic_lib::Db`, `AtomicNode::from_db`,
and `AtomicNode::db`. These APIs remain public for compatibility and are
documented as internal.

Additional schema, interchange, collection, application, and operational helpers
also remain in the crate as internal extensions. The crate README lists the
application entry points, internal modules, and existing Cargo features.

The API reference is generated from Rust code comments with Rustdoc. Generate
it with the database and transport features enabled to include those APIs:

```sh
cargo doc --locked -p atomic_lib --no-deps --features db,iroh,ws,discovery
```

`atomic_lib` is beta; application-facing breaking changes are expected before
1.0. Internal extensions have no separate application API stability guarantee.

[docs.rs](https://docs.rs/atomic_lib/latest/atomic_lib/)

[repository + issue tracker](https://github.com/ontola/atomic-server).
