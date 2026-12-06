{{#title Atomic vs Zero (Rocicorp)}}
# Atomic vs Zero

[Zero](https://zero.rocicorp.dev/docs/introduction) is a sync engine from Rocicorp that makes web apps on Postgres feel instant.
It is good at that, and it is honest about what it is not.
Atomic starts from a different place, and I want to be clear about which one, so you can pick the right tool.

Zero is a client-server system.
In its own words, it ["replicates Postgres into a SQLite replica inside `zero-cache`, then syncs subsets of rows to clients based on the queries your app runs"](https://zero.rocicorp.dev/llms.txt).
Your Postgres database stays the source of truth.

With Atomic, the data and the app's logic live on the user's device.
A server is one more peer that holds a copy and stays online.
That is what we mean by [local-first](../local-first.md).

Zero says this about itself too: ["Zero is not local-first. It's a client-server system with an authoritative server."](https://zero.rocicorp.dev/docs/when-to-use)
So this is not a contest between two answers to one question.
They answer different questions.

Everything about Zero on this page comes from its own documentation, read in December 2026, and each claim links to the page it is from.

## At a glance

| | Atomic | Zero |
| --- | --- | --- |
| **Source of truth** | Every device holds a full copy of a Drive. A server is one more peer. | Your Postgres database. `zero-cache` keeps a SQLite replica of it and syncs rows to clients. ([source](https://zero.rocicorp.dev/llms.txt)) |
| **What syncs** | A whole [Drive](../hierarchy.md), to every device that uses it. | The subset of rows that the app's queries ask for. ([source](https://zero.rocicorp.dev/docs/when-to-use)) |
| **Offline** | Reads and writes work offline. Edits wait in an outbox and sync later. | Reads of synced data keep working. Writes are rejected while disconnected. ([source](https://zero.rocicorp.dev/docs/connection#offline)) |
| **Concurrent edits** | Each Resource is a [Loro](https://loro.dev) CRDT, so edits made apart merge without a coordinator. Business rules are still yours to check. | Mutators run on the client first, and then on your server against Postgres, which decides. ([source](https://zero.rocicorp.dev/llms.txt)) |
| **Identity** | An Ed25519 keypair on the device. No signup, no server involved. See [Agents](../agents.md). | You bring your own auth provider and pass its `userID` to Zero. ([source](https://zero.rocicorp.dev/docs/auth)) |
| **Permissions** | `read` and `write` rights on the [Drive hierarchy](../hierarchy.md), checked by every node that receives data. | Code in your query and mutate endpoints on your server. ([source](https://zero.rocicorp.dev/docs/when-to-use)) |
| **Queries** | Local queries and [full-text search](../js-lib/store.md#full-text-search) on the client. No SQL. | ZQL, a query language that runs on the client and on `zero-cache`, over your Postgres schema. ([source](https://zero.rocicorp.dev/llms.txt)) |
| **Clients** | JavaScript and TypeScript, Rust, and Flutter for native apps. | TypeScript only, with React, SolidJS and React Native bindings. ([source](https://zero.rocicorp.dev/docs/when-to-use), [index](https://zero.rocicorp.dev/llms.txt)) |
| **What you run** | One [AtomicServer](../atomic-server.md) binary as an always-on peer, or none when devices sync with each other directly. | Postgres, `zero-cache`, and your own query and mutate endpoints. ([source](https://zero.rocicorp.dev/llms.txt)) |
| **Status** | Before 1.0. Breaking changes still happen. | Generally available since March 2026, with a stable API as the goal. ([source](https://zero.rocicorp.dev/docs/status)) |
| **License** | MIT. | Apache 2. ([source](https://zero.rocicorp.dev/docs/open-source)) |

## What Zero does better

Honestly, quite a lot:

- **It is stable.** Zero reached 1.0 in March 2026 and [aims to keep its API stable](https://zero.rocicorp.dev/docs/status). Atomic has not reached 1.0.
- **Partial sync.** A Zero app syncs only the rows its queries need, so it [can commonly load in under a second](https://zero.rocicorp.dev/docs/when-to-use) on a large dataset. Atomic syncs a whole Drive to each device, which suits data the size of a person or a team, not a large shared database.
- **It works with the Postgres you already have.** Zero [uses your existing schema](https://zero.rocicorp.dev/docs/when-to-use), and you can run it next to an existing REST or GraphQL API and move over in steps. Adopting Atomic is a change of data model. See [Migrating from PostgreSQL](../local-first-guide/8-from-postgres.md).
- **Server-side business logic on every write.** Because each mutation runs on your server against Postgres, you can [run arbitrary authorization, validation, or business logic on the write path](https://zero.rocicorp.dev/docs/when-to-use). In Atomic, merging does not check your business rules, and two offline devices can make edits that are each valid and together are not.
- **Fine-grained read rules.** Zero describes its [read permissions](https://zero.rocicorp.dev/docs/auth#read-permissions) as "very expressive", and they are code you write. Atomic's rights are `read` and `write` on the Drive hierarchy, which is simpler and less flexible.
- **SQL underneath.** Your data stays in Postgres, with everything that comes with it: transactions, constraints, reporting, extensions.

## What Atomic does that Zero does not try to

- **Offline writes.** Zero [does not support them](https://zero.rocicorp.dev/docs/connection#offline), and explains [why it made that choice](https://zero.rocicorp.dev/docs/connection#why-zero-doesnt-support-offline-writes). Atomic is built around them: an edit is saved on the device, signed, and sent when a peer is reachable.
- **User-owned data.** In Atomic the user's devices hold the data and the identity. Zero points people who need ["the privacy or data ownership benefits of local-first"](https://zero.rocicorp.dev/docs/when-to-use) elsewhere.
- **No server required.** Two devices can sync with each other directly. A server is an optional always-on peer.
- **Native apps.** Zero [only supports TypeScript clients](https://zero.rocicorp.dev/docs/when-to-use). The Atomic engine is a Rust library that also runs behind [Flutter](../flutter.md).
- **Apps that share data.** Atomic apps read and write the same Drive in one [open format](../atomic-data-overview.md), so your app can work with data another app made.

## Which should I pick?

Zero fits when:

- You have, or want, a Postgres database as the single source of truth.
- Your app is a web app where people are online, and it should feel instant. Zero describes its sweet spot as [apps that are broadly "like Linear"](https://zero.rocicorp.dev/docs/when-to-use).
- You need server-side validation on every write, or only a small part of a large dataset on each client.
- You want a product that has reached 1.0.

Atomic fits when:

- The app must keep working offline, including writes, for as long as it takes.
- Users should own their data, or be able to take it elsewhere.
- You want identity without a signup flow, and permissions that every node enforces.
- You are building a native app, or want devices to sync without a central server.
- You can live with a project that has not reached 1.0.

You can also combine them in one product: Postgres and Zero for the shared business data, Atomic for the part that is personal, collaborative or offline.

Next: [Building on the sync engine](building-on-the-sync-engine.md), or [Atomic vs Electric](vs-electric.md).
