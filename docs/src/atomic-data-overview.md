{{#title Atomic Data: the open format behind Atomic Sync}}
![# Atomic Data - the open format](assets/atomic_data_logo_stroke.svg)

**Atomic Data is the open format that [Atomic Sync](atomic-sync/overview.md) speaks: typed JSON with links, schemas you can share, and signed commits.**

I want you to be able to _leave_.
An app that keeps your data in its own private shape can sync it perfectly and still lock you in.
So everything Atomic Sync stores and sends is written in one open, documented format, and every app built on it reads and writes that same format.
That is what lets your users take their data elsewhere, and what lets two apps work on the same data.

If you are here to build an app, start with [Building on the sync engine](atomic-sync/building-on-the-sync-engine.md).
You can build a whole app without reading this part.
Come back when you want to know exactly what is on disk and on the wire.

## What is in the format

- **Resources.** A piece of data is a Resource: a set of property-value pairs with an identifier. Written down it is [JSON-AD](core/json-ad.md), which is simply JSON where each key is the URL of a Property.
- **Links.** A value can point at another Resource, also one on another device or another server, so data in different places connects.
- **Types.** Every Property says what datatype its values have (a `string`, a `number`, a `date`, a link, and so on), so apps know what they are reading. With [Atomic Schema](schema/intro.md) you reuse existing Classes and Properties or define your own, and share them between apps.
- **Signed commits.** A change is a [Commit](commits/intro.md), signed by the [Agent](agents.md) that made it, so anyone can check who changed what.
- **Identifiers.** Every Resource, Property and Class is named by a URL. Which shapes exist, from `https://` vocabularies to location-independent `atomic:` identifiers, is explained in [URLs and identifiers](urls.md); read that first if you are new here.

It is also [local-first](local-first.md): your identity is a key you hold, your data lives on your own devices, and devices [sync](sync.md) with each other whenever they can.
A server is optional, useful as an always-on replica rather than as the place your data has to live.

Atomic Data started in 2020 as a way to make linked data easier to use.
If you come from RDF, [the RDF page](interoperability/rdf.md) explains how the two relate, and [Coming from older Atomic Data](atomic-sync/coming-from-older-atomic-data.md) lists what changed since.

## Implementations

The format is implemented once, in Rust, as `atomic_lib`.
That library runs in [AtomicServer](atomic-server.md), in the browser (as WASM, behind `@tomic/lib`), in [Flutter apps](flutter.md) and in the CLI, so every client keeps a full local copy of its data and does its own signing and syncing.

## Atomic Data Core

Atomic Data Core is the data model: Resources, Properties, datatypes, [JSON-AD](core/json-ad.md) and [Atomic Schema](schema/intro.md).
It was designed with [these goals in mind](motivation.md):

- Give people more control over their data
- Make it easier for developers to build highly interoperable apps
- Make standardization easier and cheaper

Properties are responsible for setting the `datatype` (to ensure type-safety) and setting `shortnames` (which help to keep names short, for example in JSON serialization) and `descriptions` (which explain what a property should be used for).

[Read more about Atomic Data Core](core/concepts.md)

## Atomic Data Extended

Atomic Data Extended is a set of extra modules (on top of Atomic Data Core) that deal with identity, data that changes over time, authentication, authorization and synchronization between devices.

{{#include extended-table.md}}

## Tools & libraries

- [atomic.place](https://atomic.place) is the place to start: the hosted web app, plus the app downloads
- The **web app**: documents, tables, chat, files and an ontology editor, working offline in the browser
- The **desktop apps**, built with Tauri: the same app with a full node inside, so it can be paired with directly and act as an always-on device. Download them from [atomic.place](https://atomic.place) or the [GitHub releases](https://github.com/ontola/atomic-server/releases)
- Build a web app with [@tomic/lib](js.md), [@tomic/react](usecases/react.md) or [@tomic/svelte](svelte.md), or a native app with [Flutter / Dart](flutter.md), on top of the same Rust core
- Prefer to run your own always-on device? [Self-host atomic-server](atomicserver/installation.md), a single binary
- The command line tool [atomic-cli](rust-cli.md) and the Rust library [atomic_lib](rust-lib.md)

## Get involved

Make sure to [join our Discord](https://discord.gg/a72Rv2P) if you'd like to discuss Atomic Data with others.

## Status

Keep in mind that none of the Atomic Data projects has reached a v1, which means that breaking changes can happen.

## Reading these docs

This is written mostly as a book, so reading it in the order of the Table of Contents will probably give you the best experience.
That being said, feel free to jump around - links are often used to refer to earlier discussed concepts.
If you encounter any issues while reading, please leave an [issue on Github](https://github.com/ontola/atomic-data/issues).
Use the arrows on the side / bottom to go to the next page.

{{#include SUMMARY.md}}
