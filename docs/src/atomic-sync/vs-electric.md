{{#title Atomic vs Electric (ElectricSQL)}}
# Atomic vs Electric

[Electric](https://electric.ax/sync/postgres-sync), also known as ElectricSQL, syncs data out of a Postgres database into apps.
Its sync engine is now called Postgres Sync; ["some docs and package names still use the old naming"](https://electric.ax/sync/postgres-sync).
It is a focused tool that fits into a stack you already have.
Atomic starts from a different place, and I want to be clear about which one, so you can pick the right tool.

Electric describes Postgres Sync as a ["read-path sync engine for Postgres"](https://electric.ax/sync/postgres-sync).
It ["connects to your Postgres using a `DATABASE_URL`, consumes the logical replication stream and fans out data into Shapes"](https://electric.ax/sync/postgres-sync), which clients consume over HTTP.
Postgres stays the source of truth, and writes go back through your own backend.

With Atomic, the data and the app's logic live on the user's device.
A server is one more peer that holds a copy and stays online.
Reads, writes, identity and permissions are one package, and there is no central database.
That is what we mean by [local-first](../local-first.md).

So Electric is a part you add to a Postgres stack, and Atomic replaces the stack for the data it holds.
Which one you want depends mostly on whether you want that central database.

Everything about Electric on this page comes from its own documentation, read in December 2026, and each claim links to the page it is from.

## At a glance

| | Atomic | Electric (Postgres Sync) |
| --- | --- | --- |
| **Source of truth** | Every device holds a full copy of a Drive. A server is one more peer. | Your Postgres database. ([source](https://electric.ax/sync/postgres-sync)) |
| **What syncs** | A whole [Drive](../hierarchy.md), to every device that uses it. | [Shapes](https://electric.ax/docs/sync/guides/shapes): "a SQL query against your Postgres", so each client gets the subset it needs. ([source](https://electric.ax/sync/postgres-sync)) |
| **Reads** | From the local store, also offline. | Synced into the client store you choose, such as TanStack DB or PGlite. ([source](https://electric.ax/sync/postgres-sync)) |
| **Writes** | To the local store, signed, and synced by the engine. Also offline. | Not handled by the sync engine: "Writes go through your existing backend". Electric documents [four patterns](https://electric.ax/docs/sync/guides/writes), from online writes to a local embedded database. ([source](https://electric.ax/sync/postgres-sync)) |
| **Concurrent edits** | Each Resource is a [Loro](https://loro.dev) CRDT, so edits made apart merge without a coordinator. Business rules are still yours to check. | Decided by your backend and Postgres. Merge logic and rollbacks for local writes are yours to write, or come from a framework. ([source](https://electric.ax/docs/sync/guides/writes)) |
| **Identity** | An Ed25519 keypair on the device. No signup, no server involved. See [Agents](../agents.md). | Your existing auth: "your API, middleware and external authorization services". ([source](https://electric.ax/docs/sync/guides/auth)) |
| **Permissions** | `read` and `write` rights on the [Drive hierarchy](../hierarchy.md), checked by every node that receives data. | Shapes are HTTP resources, authorised by a proxy or by tokens from your API. ([source](https://electric.ax/docs/sync/guides/auth)) |
| **Queries** | Local queries and [full-text search](../js-lib/store.md#full-text-search) on the client. No SQL. | SQL in Postgres, and whatever your client store offers. |
| **Clients** | JavaScript and TypeScript, Rust, and Flutter for native apps. | TypeScript and Elixir clients, and an HTTP API for ["any language that speaks HTTP and JSON"](https://electric.ax/llms.txt). |
| **What you run** | One [AtomicServer](../atomic-server.md) binary as an always-on peer, or none when devices sync with each other directly. | Postgres, the Electric sync service [in front of it](https://electric.ax/docs/sync/guides/installation), and your API for writes and auth. Or Electric Cloud for the sync service. ([source](https://electric.ax/docs/sync/guides/deployment)) |
| **Status** | Before 1.0. Breaking changes still happen. | Past 1.0. ([source](https://electric.ax/sync/postgres-sync)) |
| **License** | MIT. | Apache 2. ([source](https://github.com/electric-sql/electric/blob/main/LICENSE)) |

## What Electric does better

Honestly, quite a lot:

- **It is past 1.0.** Atomic is not.
- **It keeps your stack.** Electric's design is to ["integrate with your existing stack"](https://electric.ax/docs/sync/guides/writes). You keep Postgres, your API, your auth and your business logic, and add sync to the read path. Adopting Atomic is a change of data model. See [Migrating from PostgreSQL](../local-first-guide/8-from-postgres.md).
- **Partial sync.** A Shape is a query, so a client holds only the rows it needs. Atomic syncs a whole Drive to each device, which suits data the size of a person or a team, not a large shared database.
- **Fan-out to many readers.** Data is delivered over an HTTP API that works with CDNs, which Electric says allows ["millions of concurrent users subscribing to real-time updates"](https://electric.ax/sync/postgres-sync). An AtomicServer is a single-node store aimed at app-sized data.
- **Auth is ordinary HTTP.** ["You can use existing primitives, such as your API, middleware and external authorization services."](https://electric.ax/docs/sync/guides/auth) If you already have those, nothing new has to be learned.
- **Server-side validation on every write.** Writes pass through your backend, so it can refuse them. In Atomic, merging does not check your business rules.
- **SQL.** Your data stays in Postgres, with transactions, constraints, reporting and extensions.
- **A managed service.** Electric Cloud runs the sync service for you.

## What Atomic does that Electric leaves to you

- **The write path.** With Electric you choose and build it. Its own guide lists the trade-offs: with online writes ["applications won't work offline"](https://electric.ax/docs/sync/guides/writes), and the full local-first pattern ["comes at the cost of increased complexity"](https://electric.ax/docs/sync/guides/writes). In Atomic a write is one call, `resource.save()`, and it works offline.
- **Merging.** Edits made apart merge in the CRDT. You do not write merge or rollback code for the ordinary case.
- **Identity and permissions.** They are part of the engine, and every node checks them. There is no auth service or proxy to run.
- **No central database.** Devices hold the data, and can sync without a server. That is where the ownership and privacy benefits come from.
- **Apps that share data.** Atomic apps read and write the same Drive in one [open format](../atomic-data-overview.md), so your app can work with data another app made.

## Which should I pick?

Electric fits when:

- You have a Postgres database and a backend, and want live, fast reads from it in your app.
- Many clients read the same data, and scale on the read path matters.
- You want to keep writes, auth and business logic where they are.
- You want a product that is past 1.0.

Atomic fits when:

- You do not want to build and run a backend for this data at all.
- The app must keep working offline, including writes, without you writing the merge logic.
- Users should own their data, or be able to take it elsewhere.
- You want identity without a signup flow, and permissions that every node enforces.
- You can live with a project that has not reached 1.0.

You can also combine them in one product: Postgres and Electric for the shared business data, Atomic for the part that is personal, collaborative or offline.

Next: [Building on the sync engine](building-on-the-sync-engine.md), or [Atomic vs Zero](vs-zero.md).
