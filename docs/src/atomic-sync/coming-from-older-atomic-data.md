{{#title Coming from older Atomic Data: what changed}}
# Coming from older Atomic Data

If you last looked at Atomic Data between 2020 and 2023, you met a specification for linked data, with AtomicServer as a graph database and headless CMS that clients talked to over HTTP.
Blog posts, tutorials and the memory of language models still describe that.
A lot has changed since, and this page is the short version.

The idea underneath did not change: you should have control over your data.
What changed is where the data lives.
It used to live on a server you could host yourself.
Now it lives on your own devices, and a server is optional.

## What changed

| Then | Now |
| --- | --- |
| The server holds the data, and clients fetch it over HTTP. | Every device holds a full copy and reads and writes it locally. See [local-first](../local-first.md). |
| AtomicServer is the product. | [AtomicServer](../atomic-server.md) is one always-on node. The same engine, `atomic_lib`, runs in the browser, on desktop and on phones. |
| A Commit lists changes in `set`, `remove` and `push` fields. | A [Commit](../commits/intro.md) carries a signed [Loro](https://loro.dev) CRDT update. The server rejects the old fields. |
| Commits form a chain through `previousCommit`. | Each Resource is a CRDT document, so edits made apart merge. `previousCommit` is an optional audit pointer, [not a causal gate](../commits/concepts.md). |
| A Resource is named by its `https://` URL on a server. | New Resources get a location-independent `atomic:` identifier, derived from their first signed commit. `https://` URLs remain for vocabularies and older data. See [URLs and identifiers](../urls.md). |
| A server has to exist before you can have an identity or create data. | An [Agent](../agents.md) is an Ed25519 keypair, named `atomic:agent:{publicKey}`. Nobody issues it, and no server has to exist first. |
| Live updates go from a server to its clients over a WebSocket. | [Atomic Sync](overview.md) is a binary protocol that reconciles whole Drives, over WebSocket, Iroh and WebRTC. See [transports](transports.md). |
| History comes from the `/version` and `/all-versions` endpoints. | History comes from the Resource's own Loro document. Those endpoints are gone. |
| The server stores data in sled. | The server stores data in redb, and migrates a sled store on first start. |
| "Atomic Data" is the name for everything. | **Atomic Data** is the format, **Atomic Sync** is the engine, and [atomic.place](../all-in-one-workspace.md) is the app. |

The identifier `did:ad:…` that you may have seen in between is the earlier spelling of `atomic:…`.
It is still accepted and names the same thing.

## What stayed

- Data is still Resources with typed Properties, described by Classes, and written as [JSON-AD](../core/json-ad.md).
- Properties and Classes are still named by URLs, and you still reuse or define your own with [Atomic Schema](../schema/intro.md).
- Every change is still a Commit signed by an Agent.
- Rights are still `read` and `write` on a [hierarchy](../hierarchy.md), inherited from the parent.
- The server still answers plain HTTP requests for Resources, as JSON-AD and other serializations.
- It is still MIT licensed.

## If you have code from before

- Update the libraries together with the server: `@tomic/lib`, `@tomic/react`, `atomic_lib` and `atomic-cli` 0.41 or later. Older clients cannot write to a 0.41 server.
- Write through `resource.set()` and `resource.save()`. Commits built by hand with `set` or `remove` fields no longer work.
- Treat subjects as opaque strings. They can be `atomic:`, `did:ad:` or `https://`, and the same Resource can arrive in more than one spelling. Normalize them with `canonicalIdentifier()` before comparing, and compare Agents with `sameAgent()`.
- Install `loro-crdt` next to `@tomic/lib`, and call `await enableLoro()` when your app starts.

For a self-hosted server, [What changed in 0.41, and how to upgrade](../atomicserver/upgrade-0.41.md) has the steps, and the [CHANGELOG](https://github.com/ontola/atomic-server/blob/develop/CHANGELOG.md) lists every change.

## If you come from RDF

Atomic Data began as a way to make linked data easier to use, and it still shares that model.
[How does Atomic Data relate to RDF?](../interoperability/rdf.md) explains the relation.
You do not need to know RDF to build on Atomic Sync.
