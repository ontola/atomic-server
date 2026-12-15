# Interpreting a Drive after sync or restore

A device that receives a Drive should be able to interpret its hash-identified fields offline. For example, an Issues table can use a Property defined under an Ontology on another Drive. A fresh replica should know that `priority` is an integer even if it has never connected to the Ontology's host.

## Hashed Properties and Classes are public

A hashed Property ID (`atomic:prop:`) is the hash of the Property's parent namespace, shortname and datatype. Knowing the ID means you may read what it defines. Hashed Properties are therefore readable without hierarchy or authorization checks, wherever they are kept, and a node needs no rights pass to decide who may receive their [identity fields](../schema/property-identity.md). This applies to the hashed resource itself, not to resources below it.

Hashed Classes (`atomic:class:`) follow the same rule once hashed Class IDs land. Until then, [Classes](../schema/classes.md), Ontologies and Collections keep URL-based identifiers, travel as ordinary resources when included in the Drive, and an external definition can remain unresolved offline.

## The schema block

Each node keeps one set of the `atomic:prop:` IDs a Drive uses, and adds to it when a commit is applied. The set covers the fields of every row, and the fields a Class `requires` or `recommends` even before a row uses them. A node that has no set for a Drive yet builds it once from the Drive's rows. The set only grows: an ID that is no longer used costs a few bytes and reveals nothing that the ID does not already prove.

One helper turns that set into the Drive's schema block: for each ID, its canonical ID and its three identity fields, taken from the local definition or from the verified cache. Labels, descriptions, grants and history stay with the original resource. The block is the same for every recipient.

## When to send it

Each node proactively sends the schema block **once per Drive per connection** when the peer supports schema exchange (`drive-schema`), before the data that needs it. A matching Drive hash or an empty row diff still sends it, so a fresh cache is populated. Repeated probes and live edits reuse the cache. A new connection picks up fields introduced since the previous exchange. A block larger than one frame is split over several frames. Older peers continue to exchange data with their existing frames.

Cloud Vault packs the same block inside each encrypted checkpoint or incremental pack. Restore caches it when opening the pack, so a subsequent backup can reuse the identities even if the original Ontology is unavailable. Older packs can lack the block.

## Verification

The hash is the whole admission check. Recompute each Property ID from its three identity fields, discard mismatches and keep valid entries in a cache keyed by ID. Verify a cached entry on lookup. A cached identity supplies datatype information without creating an editable resource or granting access to anything. The cache is bounded, since any signed-in peer can send valid identities nobody uses.

To check the result, sync an Issues Drive to an empty store and separately restore its checkpoint and a later incremental pack. With the schema host offline, both copies should resolve the same Property IDs and datatypes. A damaged definition must leave its field unresolved unless another valid copy exists.

[Implementation and wire format in #2858](https://github.com/ontola/atomic-server/pull/2858).
