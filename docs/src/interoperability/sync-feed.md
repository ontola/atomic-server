# Publication feeds (`/sync-feed`)

A publication feed lets a system that does not speak Atomic Sync follow a set of
records by cursor: read a snapshot once, then poll the feed from the last cursor.
The shape follows the event-polling pattern of the Dutch open data standards
(ODS), so a consumer written for one of those reads an AtomicServer feed without
new code. AtomicServer itself knows nothing about the records: the app that
publishes decides what goes in.

## Publishing

1. Create a resource of class [`Feed`](https://atomicdata.dev/classes/Feed) in a
   drive the public can read. Its `feedDescription` (JSON) is returned as the
   service document, for example `{"resourceTypes": ["Article"], "licentie": "CC0-1.0"}`.
2. For every item you publish, keep one child of class
   [`FeedEntry`](https://atomicdata.dev/classes/FeedEntry) with the current record
   in `feedRecord` (JSON):

   ```json
   {
     "op": "upsert",
     "resourceType": "Article",
     "resource": { "source": "my-app", "id": "42" },
     "data": { "title": "..." }
   }
   ```

   `op` is `upsert` (default), `delete` or `redact`. Update the entry when the
   item changes, set `op: "delete"` (with a reason in `verwijderreden`) to take it
   back, and `redact` to also remove its earlier rows from the log.

Every write of an entry appends a row to the feed's log in the same batch as the
commit. A write that leaves the record unchanged appends nothing. Destroying an
entry appends a `delete`. The server adds `sequenceNumber` (per feed, only
grows), `storedAt` and, for an `upsert`, `contentHash` (`sha256:` over the
canonical record). `delete` and `redact` rows carry no `data`. A `redact` lists
the removed rows in `geredigeerdeSequenceNumbers`; those are the only gaps in the
numbering. The log is kept permanently.

## Reading

Only a feed the public may read is served; any other id answers 404.

| Request | Answer |
| --- | --- |
| `GET /sync-feed/{id}` | The `feedDescription` plus `feedUrl`, `snapshotUrl` and `retentie` |
| `GET /sync-feed/{id}/snapshot?cursor=&limit=` | `records` (the current `upsert` of every item), `feedCursor`, `cursor`, `hasMore`, `next` |
| `GET /sync-feed/{id}/feed?cursor=&limit=` | `records` after `cursor`, `cursor`, `head`, `hasMore`, `next` |

`{id}` is the feed's DID without `did:ad:`. `limit` is 1 to 1000 (default 500).
Cursors are opaque. `feedCursor` is taken before the snapshot is read, so a
consumer that continues on the feed from it misses nothing; a row it already saw
in the snapshot arrives again with the same `contentHash`. A bad `cursor` or
`limit` answers `400` as `application/problem+json`. A consumer stores the last
`cursor` and polls until `hasMore` is false.
