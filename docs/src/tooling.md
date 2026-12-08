{{#title Atomic Sync libraries and tools}}
# Atomic Sync libraries and tools

These are not client libraries that talk to a server.
Each library _is_ a node: it holds a local store, signs your edits, checks permissions and syncs with other devices.
A server is optional, one more node that stays online.
All of them are MIT licensed.

## Sync libraries

Build your app on one of these.

| Library | For | What it is |
| --- | --- | --- |
| [@tomic/lib](js.md) | Browser and Node, TypeScript | The Rust core compiled to WebAssembly: store, signing and sync |
| [@tomic/react](usecases/react.md) | React | Hooks on top of `@tomic/lib` |
| [@tomic/svelte](svelte.md) | Svelte and SvelteKit | Stores and components on top of `@tomic/lib` |
| [atomic_lib](rust-lib.md) | Rust | The core itself: store, commits, sync engine and transports ([docs.rs](https://docs.rs/atomic_lib/latest/atomic_lib/)) |
| [Flutter / Dart](flutter.md) | Native mobile and desktop apps | `atomic_lib` through a Dart binding, with a local store and peer sync |

New here? Start with [Build a local-first app](local-first-guide/1-index.md).

## Tools

Command-line tools and helpers around the libraries.

- [@tomic/cli](js-cli.md): generate TypeScript types from an ontology.
- [@tomic/template](create-template/atomic-template.md): start a Next.js or SvelteKit project that is already wired up.
- [atomic-cli](rust-cli.md): read and edit data in a drive from the terminal.
- [Raycast extension](https://www.raycast.com/atomicdata-dev/atomic-data-browser): full-text search from Raycast.

## Want to add to this list? Some ideas for tooling

Open a PR and [edit this file](https://github.com/ontola/atomic-server/edit/develop/docs/src/tooling.md) to add your project!

### Atomic Companion

A mobile app for granting permissions to your data and signing things. See [github issue](https://github.com/ontola/atomic-data-docs/issues/45).

- Show a notification when you try to log in somewhere with your agent
- Notifications for mentions and other social items
- Check uptime of your server

### Atomizer (data importer and conversion kit)

- Import data from some data source (CSV / SQL / JSON / RDF), fill in the gaps (mapping / IRI creation / datatypes) an create new Atoms
- Perhaps a CLI, library, GUI or a combination of all of these

### Atomic Preview

- A simple (JS) widget that can be embedded anywhere, which converts an Atomic Graph into an HTML view.
- Would be useful for documentation, and as a default view for Atomic Data.
- Use `@tomic/react` and `@tomic/lib` to get started

### Atomic-Dart as a pub.dev package

The [Flutter SDK](flutter.md) exists as two packages in the repository, `atomic_store` and `atomic_store_flutter`. What remains is publishing them to pub.dev, so apps can depend on a version instead of a git ref.
