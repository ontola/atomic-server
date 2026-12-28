{{#title Atomic Sync: the backend that lives inside your app}}
# Build on Atomic Sync

**Atomic Sync is a local-first data layer for apps: storage, identity, permissions and sync in one library.**
It is the backend that lives inside your app.

Every developer who builds an app for more than one device ends up building the same things: where the data is stored, who you are, who may change what, how edits merge, and how they reach the other devices.
Usually that becomes a database, an auth service, an API and a hosting bill, and all of your users' data ends up on your server.
With Atomic Sync your app writes to a local store on the user's device, and identity, signing, permissions, history and sync come with it.
You can use it without running the atomic.place app.

Coming from Supabase or Firebase? See [Atomic vs Supabase and Firebase](vs-supabase-firebase.md).
Comparing sync engines? See [Atomic vs Zero](vs-zero.md) and [Atomic vs Electric](vs-electric.md).
Building with a coding agent? See [Build an app with a coding agent](build-with-a-coding-agent.md).

## What you get

- **A local store.** Your app reads and writes data on the device, so it is fast and keeps working offline. See [local-first](../local-first.md).
- **Identity without a signup.** A user is an [Agent](../agents.md): a keypair made on the device. There is no account to register before the app works.
- **Permissions on every node.** `read` and `write` rights sit on the [Drive hierarchy](../hierarchy.md), and every node that receives an edit checks the signature and the right. Not only your backend.
- **Edits that merge.** Each Resource is a [Loro](https://loro.dev) CRDT document, so changes made apart come together without a coordinator.
- **Sync over the transport that fits.** WebSocket to an always-on node, Iroh between native apps, WebRTC between a browser and another browser or a native app. See [transports](transports.md).
- **History.** Every change is a signed [Commit](../commits/intro.md), so you can show who changed what, and go back.

The always-on node is an [AtomicServer](../atomic-server.md): one binary you run yourself.
It holds a copy and makes the data reachable, but it is one more peer and it owns nothing.

## Your app starts with the data your users already have

Most apps start empty, and what you make in them stays in them.
Atomic apps share _one data model_.
A user has a [Drive](../hierarchy.md), and every Atomic app reads and writes in it, with the rights the user gives.
So your app can show the contacts, documents or tasks that are already there, and what your app makes is usable in [atomic.place](../all-in-one-workspace.md) and in other apps.

This works because apps agree on _shared types_.
A `Person` or an `Event` is described once, as a Class with typed Properties, and that description travels with the data.
You reuse the types that exist and add your own where you need them. See [Atomic Schema](../schema/intro.md).

## Why I built it this way

I want people to have control over their data again.
An app that keeps everything on one company's server makes it hard to leave, and gives that company a reason to keep it that way.
When the data and the logic live on the user's device, in an [open format](../atomic-data-overview.md), your users are not locked in to you, and you are not locked in to a cloud.
If you handle personal data, there is a practical side too: a central database you never built is one you do not have to secure.
The full argument is in the [motivation](../motivation.md).

## Is it ready?

Atomic has not reached 1.0, and breaking changes still happen.
It runs [atomic.place](../all-in-one-workspace.md) every day, on the same libraries you would use.
Read [When (not) to use it](../when-to-use.md) before you commit, and [what the engine does not decide](#what-the-engine-does-not-decide) below.

## In the browser or Node: `@tomic/lib`

`@tomic/lib` runs the same Rust core as the app, compiled to WebAssembly, on top of OPFS in the browser.

- [Build a local-first app](../local-first-guide/1-index.md) is the guided path: an identity, a local Drive, persistence, syncing to a server and a second device.
- Point a store at a server with `store.setServerUrl(url)`. Track progress with the `StoreEvents.SyncStatusChanged` event, which reports whether the server is connected and how many edits are still pending.
- [Store](../js-lib/store.md), [Agent](../js-lib/agent.md) and [Resource](../js-lib/resource.md) are the reference pages. `resource.save()` applies a change locally first and queues it for delivery.
- [`@tomic/react`](../usecases/react.md) and [`@tomic/svelte`](../svelte.md) wrap the store in hooks and components.

## In Rust: `atomic_lib`

`atomic_lib` provides the store, the signed commits and the sync engine.
The transports are Cargo features: `ws` for WebSocket clients, `iroh` for native peers, `webrtc` for direct sync with a browser, `discovery` for the pkarr lookup.
`AtomicNode` is a convenience facade with local saves that go to the outbox and commit ingestion policies. See [atomic_lib](../rust-lib.md) and the [crate README](https://github.com/ontola/atomic-server/blob/develop/lib/README.md).
The Flutter SDK wraps the same crate. See [Flutter / Dart](../flutter.md).

## What the engine does not decide

The engine converges copies and enforces who may write. It can't know what your data _means_.
As the [overview](overview.md) says, merging does not check business rules, so your app still decides:

- what counts as the same record, and how rejected or ambiguous changes are reviewed;
- key backup and recovery, since an identity is a key;
- how to migrate data when your model changes.

See [Choose transports and design for offline edits](../local-first-guide/7-design-decisions.md) and [Migrating from PostgreSQL](../local-first-guide/8-from-postgres.md).

## If you need to speak the protocol yourself

The [wire protocol](../websockets.md) documents every frame, and `lib/src/sync/protocol_vectors.json` holds golden vectors that the Rust and TypeScript encoders are tested against.
