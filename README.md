<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./logo-dark.svg">
  <img alt="atomic.place" src="./logo.svg">
</picture>

[![crates.io](https://img.shields.io/crates/v/atomic-server)](https://crates.io/crates/atomic-server)
[![Discord chat](https://img.shields.io/discord/723588174747533393.svg?logo=discord)](https://discord.gg/a72Rv2P)
[![MIT licensed](https://img.shields.io/github/license/ontola/atomic-server.svg?color=blue&logo=github&logoColor=blue)](./LICENSE)
[![github](https://img.shields.io/github/stars/ontola/atomic-server?style=social)](https://github.com/ontola/atomic-server)

This repository holds two things that share one codebase:

- **[Atomic Sync](https://atomic.place/sync)**, a local-first data layer for your own app: storage, identity, permissions
  and sync in one library, for JavaScript, Rust and Flutter. A server is optional.
- **[atomic.place](https://atomic.place)**, a workspace built on Atomic Sync, with documents, tables, files, chat and apps.
  It works on your device, and can sync through an AtomicServer you host yourself or through the hosted service.

Both write their data in [Atomic Data](https://docs.atomicdata.dev/atomic-data-overview), an open format. That is why an app you
build with Atomic Sync can work with the same tasks, contacts and documents that you see in atomic.place.

[Build an app with Atomic Sync](#atomic-sync-build-your-own-app) · [Try atomic.place](#try-atomicplace) · [Documentation](https://docs.atomicdata.dev)

_Status: alpha. [Breaking changes](CHANGELOG.md) are expected until 1.0, so pin your versions._

## Atomic Sync: build your own app

Every device keeps a full copy of the data, and Atomic Sync passes the changes between those copies.
The app reads and writes its own copy, so it is fast and keeps working without a connection.

```mermaid
flowchart LR
  subgraph apps [Native apps]
    laptop[Laptop] <-->|Iroh| phone[Phone]
    phone <-->|Iroh| tablet[Tablet]
    laptop <-->|Iroh| tablet
  end
  subgraph browsers [Browsers]
    b1[Your browser] <-->|WebRTC| b2[Sam's browser]
  end
  apps <-. WebSocket or Iroh .-> server[AtomicServer, optional]
  server <-. WebSocket .-> browsers
  script[Script] -. HTTP .-> server
```

- **Works offline, also for changes.** An edit is saved on the device first and sent when another device can be reached.
- **Edits merge.** Every resource is a [Loro](https://loro.dev) CRDT document, so changes made apart come together.
- **Identity without a signup.** A user is a key pair made on the device.
- **Permissions are checked on both sides.** A device only sends what the other may read, and only takes changes from
  someone who may write. Every edit is signed by its maker.
- **Devices sync directly.** Native apps connect over [Iroh](https://iroh.computer), browsers over WebRTC.
  Between a browser and a native app, count on an AtomicServer for now. It also keeps the data reachable when your
  devices are off.

```sh
npm install @tomic/lib loro-crdt
```

```ts
import { Agent, JSCryptoProvider, Store, core, enableLoro } from '@tomic/lib';

await enableLoro();

// An identity is a key pair. No request is made.
const keys = await Agent.generateKeyPair();
const agent = new Agent(new JSCryptoProvider(keys.privateKey), `atomic:agent:${keys.publicKey}`);

// A store and a drive, without a server. In this example the data stays in memory.
const store = new Store({ agent, inMemory: true });
const drive = await store.createDrive('Reading list', { unhosted: true });
store.setDrive(drive.subject);

const book = await store.newResource({
  parent: drive.subject,
  propVals: { [core.properties.name]: 'The Dispossessed' },
});
await book.save();
```

Next: [keep the data after a reload](https://docs.atomicdata.dev/local-first-guide/4-persist),
[add a second device](https://docs.atomicdata.dev/local-first-guide/6-phone), [use Flutter](https://docs.atomicdata.dev/flutter)
or [let a coding agent build it](https://docs.atomicdata.dev/atomic-sync/build-with-a-coding-agent).
See also [how it compares to other tools](#alternatives).

## atomic.place: the workspace

![A board of tasks in atomic.place, with a column per status and cards that show the due date and estimate](docs/src/assets/app/kanban.png)

| Documents | Tables | Group chat |
| --- | --- | --- |
| ![A document with a quarterly plan, open next to the sidebar of the drive](docs/src/assets/app/documents.png) | ![The same tasks as a table, with columns for status, due date and estimate, and totals per status](docs/src/assets/app/tables.png) | ![A team chat room where four people discuss a launch](docs/src/assets/app/chat.png) |

The [documentation](https://docs.atomicdata.dev/all-in-one-workspace) shows the rest, such as meetings, canvas, forms and AI chat.

## Try atomic.place

- **In your browser:** open [app.atomic.place](https://app.atomic.place/app/welcome) and press _Get started_. You don't need an account: what you make is stored in your browser.
- **On your computer:** [download the app](https://atomic.place/app) for macOS, Windows or Linux. The Android and iOS apps are still being tested.
- **On your own server:** run the command below and open `http://localhost`. The [installation guide](https://docs.atomicdata.dev/atomicserver/installation) covers binaries, HTTPS and updates.

```sh
docker run -p 80:80 -v atomic-storage:/atomic-storage ghcr.io/ontola/atomic-server
```

## What is in this repo

- **atomic.place**, the workspace in the [browser](/browser/data-browser), on [desktop](/desktop)
  and on mobile.
- **AtomicServer**, the [self-hostable server](/server) for storage, search, sharing and sync.
- [`docs`](docs/README.md) documentation for Atomic Sync, the Atomic Data format and atomic.place ([docs.atomicdata.dev](https://docs.atomicdata.dev)).
- [Atomic Data Browser](/browser/data-browser/README.md), the React front-end for atomic.place.
- [`@tomic/lib`](/browser/lib/README.md) JS NPM library.
- [`@tomic/react`](/browser/react/README.md) React NPM library.
- [`@tomic/svelte`](/browser/svelte/README.md) Svelte NPM library.
- [`atomic_lib`](lib/README.md) Rust library.
- [`atomic-cli`](cli/README.md) terminal client.
- [`flutter`](/flutter) a Dart / Flutter client (with the Atomic demo app)

## Features

<!-- We re-use this table in various places, such as README.md and in the docs repo. Consider this the source. -->
- 🏠  **Local-first**: works offline in the browser, syncs when you reconnect with [Atomic Sync](https://docs.atomicdata.dev/sync).
- 🔄  **Real-time collaboration**: live cursors, typing indicators, and following what a teammate is doing.
- 📄  **Documents**: collaborative rich text, like Google Docs or Notion.
- 🗄️  **Tables**: strict schema, keyboard navigation, copy / paste. Like Airtable.
- 📋  **Kanban, calendar, dashboard and timer views** on any table.
- 🧰  **Templates**: issue tracker, CRM, project tasks, time tracker and more.
- 🌐  **Websites**: design pages in the browser, publish in one click, roll back any version.
- 🗂️  **Virtual drive**: mount your drive as a folder in Finder or Explorer (desktop app).
- ✨  **AI** with [MCP](https://modelcontextprotocol.io/) support, any model via OpenRouter or local Ollama.
- 🧩  **Apps**: custom screens in plain JavaScript, backed by your own data.
- 🔌  **Plugins and integrations**: Wasm plugins, and syncing from GitHub and more.
- 💬  **Group chat**: channels with attachments, search and replies.
- 🎥  **Meetings**: video calls with shared notes and presence.
- 🎨  **Canvas**: an infinite drawing surface, shared live.
- 📂  **Files**: upload, download and preview attachments.
- 🔧  **Custom data models**: your own classes and properties in the Ontology Editor, shared as [Atomic Schema](https://docs.atomicdata.dev/schema/intro.html).
- 🔒  **Encrypted at rest**: each agent's local database is encrypted under their own key.
- 💾  **Versioning**: full history, every write a signed [Atomic Commit](https://docs.atomicdata.dev/commits/intro.html).
- 🔎  **Full-text search**: typeahead and fuzzy, often under 3ms, same index on server and client.
- 🔐  **Authorization**: read / write rights, [hierarchies](https://docs.atomicdata.dev/hierarchy.html) and [invite links](https://docs.atomicdata.dev/invitations.html).
- ⚙️  **RESTful API** with [JSON-AD](https://docs.atomicdata.dev/core/json-ad.html), plus RDF, Turtle, N-Triples and JSON-LD.
- 📖  **Pagination, sorting and filtering** with [Atomic Collections](https://docs.atomicdata.dev/schema/collections.html).
- 🚀  **Fast**: under 1ms median response time, powered by actix-web and redb.
- 🪶  **One binary** (~70MB): server, web app, search, database and automatic HTTPS.
- 💻  **Runs everywhere**: linux, windows, mac, arm, plus desktop and mobile apps.
- 📚  **Libraries** for JavaScript, React, Svelte, Rust and Dart / Flutter.

https://github.com/user-attachments/assets/32e82de5-11ca-4c2e-8c25-b293d79f6023

## Alternatives

Several good products overlap with this one, and some of them will suit you better.
This is what we found in their own documentation in December 2026. If something is wrong or out of date, please open an issue.

| Product | Choose it when | How atomic.place differs |
| --- | --- | --- |
| [Notion](https://www.notion.com) | You want a mature, polished workspace and don't mind that it is a cloud service. | Everything you open is stored on your device first, also in the browser. Notion works offline in its desktop and mobile apps, for [pages you or Notion downloaded](https://www.notion.com/help/use-pages-offline). You can also run the atomic.place server yourself. |
| [Anytype](https://anytype.io) | You want your whole workspace to be [end-to-end encrypted](https://github.com/anyproto/anytype-ts#readme), so that no server can read it. | A server that hosts your drive can read that drive (see below). Our code is MIT licensed, while the Anytype apps have a [source-available licence](https://github.com/anyproto/anytype-ts/blob/main/LICENSE.md) with limits on commercial use. |
| [AppFlowy](https://appflowy.com) | You want an open source app that looks and works a lot like Notion. | Our server is open source too, without a limit on users. The current AppFlowy server is [closed source](https://github.com/AppFlowy-IO/AppFlowy-Cloud#readme), and hosting it yourself is free for one user and three guests. |
| [AFFiNE](https://affine.pro) | You want documents and a whiteboard that flow into each other. | We add tables with a strict schema, chat, apps and an API on the same data. AFFiNE is mostly MIT licensed, but its server code has [its own licence](https://github.com/toeverything/AFFiNE/blob/canary/LICENSE). |
| [Obsidian](https://obsidian.md) | You write notes mainly for yourself and want them as [plain Markdown files](https://obsidian.md/help/data-storage) in a folder. | Several people can type in the same document at once, which [Obsidian doesn't support yet](https://obsidian.md/help/sync/collaborate). We store data in a database and not as Markdown files. |
| [NocoDB](https://nocodb.com) | You already have a [MySQL or PostgreSQL database](https://nocodb.com/docs/product-docs/data-sources/connect-to-data-source) and want a spreadsheet view on top of it. | We bring our own database and can't sit on top of an existing one. Tables work offline and live next to your documents and chat. |

If you are building an app and compare us as a backend:

| Product | Choose it when | How Atomic Sync differs |
| --- | --- | --- |
| [Supabase](https://supabase.com/docs/guides/self-hosting) | You want PostgreSQL and SQL queries, with a large ecosystem around it. | The data lives in your app and syncs. There is no SQL. |
| [PocketBase](https://pocketbase.io/docs/) | You want a small backend in one file, with SQLite and a simple REST API. | We also ship as one binary, but the client keeps a full copy, works offline and merges edits. |
| [Zero](https://zero.rocicorp.dev/docs/introduction) or [Electric](https://electric.ax/sync/postgres-sync) | You have a Postgres database and want its data live in your app. | There is no central database: every device has a full copy, and changes made offline are kept. Compare with [Zero](https://docs.atomicdata.dev/atomic-sync/vs-zero) and [Electric](https://docs.atomicdata.dev/atomic-sync/vs-electric). |
| [Yjs](https://docs.yjs.dev) or [Automerge](https://automerge.org/docs/hello/) | You want a CRDT library, and to choose storage, login and permissions yourself. | Those parts are included, and work the same on every device. |
| [Jazz](https://jazz.tools/docs) | You write TypeScript and want a relational database with live queries inside your own backend. | We also have Rust and Flutter libraries, a shared data format, and a finished workspace on the same data. |

**When atomic.place is not the right choice:**

- You need software that has been stable for years. We are in alpha, and updates can break things.
- You want a server that can't read your data. Whoever runs an AtomicServer can read the drives it hosts. A drive that isn't on a server stays on your own devices, and its optional Cloud Vault backup is encrypted with your key. [Read who can see what.](https://docs.atomicdata.dev/personal-data-store#where-your-data-lives)
- You need heavy analysis on large datasets. A SQL database or a data warehouse is made for that.

## Documentation

Check out the [documentation] for installation instructions, API docs, and more.

## Contribute

Issues and PRs are welcome!
And join our [Discord][discord-url]!
[Read more in the Contributors guide.](CONTRIBUTING.md)

## Funding

Atomic Data and AtomicServer have been supported by [NLnet](https://nlnet.nl) through the NGI
Assure, NGI0 Entrust and NGI0 Commons funds, with financial support from the European Commission's
[Next Generation Internet](https://ngi.eu) programme, and through Eurostars. This is a large part
of why the project is MIT licensed and has no proprietary core.
[Details and grant agreement numbers](https://docs.atomicdata.dev/acknowledgements.html).

## Licence and trademarks

The code is [MIT licensed](./LICENSE) — fork it, modify it, sell it.

The Atomic **names and logos** are not covered by that grant; they are
reserved. Trademark is what lets the code stay permissively licensed, so a
fork can do anything except present itself as the official Atomic Server. See
[TRADEMARKS.md](./TRADEMARKS.md) for the policy and [brand/](./brand/) for the
artwork, which is the single source of truth for every icon across all the
Atomic apps.

[documentation]:https://docs.atomicdata.dev/atomicserver/installation

[discord-badge]: https://img.shields.io/discord/723588174747533393.svg?logo=discord
[discord-url]: https://discord.gg/a72Rv2P
