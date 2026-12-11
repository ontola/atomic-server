# Interpreting a Drive after sync or restore

Drive sync and Vault backup should preserve the definitions a fresh store needs to interpret the transferred data offline. Start with the readable Drive root and its readable descendants, identified through the parent hierarchy. Then find the definitions used by those Resources, including definitions whose parent belongs to another Drive.

| When the data uses… | What the receiving store should be able to resolve |
| --- | --- |
| A Property as a field | The Property and its datatype, so an offline editor can validate the field. |
| A Class in `isA` | The Class definition and the Properties it declares, so a client can interpret the schema even for fields that have no value yet. |
| A Collection whose query is needed to interpret a field or view | The Collection definition, including the Properties and Classes used by its filters and sort order. Query results still depend on the data available to the reader. |

Apply the same rule to the included definitions. Track visited subjects so shared definitions and cycles are processed once. A link to an ordinary Resource, or its appearance on a page of Collection results, does not by itself require copying it.

Read permission on a Drive does not grant read permission on a definition held elsewhere. Send only definition data that the sync recipient or backup audience may read. Keep the definition’s identifier and parent intact. For content-addressed definitions, verify the fields covered by the identifier before using them. If a necessary definition is unavailable, the receiver should treat it as unresolved.

For example, suppose an Issue on Drive B has a custom integer Property defined on Drive A. Sync B to an empty store, or restore B’s backup into one. With A offline, the editor should still accept an integer for that Property and reject text. An incremental transfer that introduces a new Property should also supply its definition when permitted.

## Implementation coverage

The [sync implementation](https://github.com/ontola/atomic-server/pull/2858) transfers the ontology identifier, shortname and datatype that identify a readable `atomic:prop:` field. WebSocket, Iroh and WebRTC reconciliation pushes can carry those fields with the row that uses the Property. For subsequent edits, WebSocket and Iroh peers advertising `update-properties` can receive definitions in a live `UPDATE`. A browser sending a signed edit over WebRTC can include definitions if the recipient advertises `commit-properties`.

Browser-to-server WebSocket uploads still omit definitions. A reconciliation that finds no changed rows sends no definitions either. A fresh replica can resolve the datatype offline once it has accepted a row and verified the accompanying definition.

The [Vault implementation](https://github.com/ontola/atomic-server/pull/2859) carries the same fields in checkpoints and incremental packs when the backup audience may read them. General Class and Collection dependency transfer remains open.
