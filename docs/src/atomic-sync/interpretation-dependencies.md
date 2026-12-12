# Interpreting a Drive after sync or restore

A device that receives a Drive should be able to interpret its hash-identified fields offline. For example, an Issues table can use a Property defined under an Ontology on another Drive. A fresh replica should know that `priority` is an integer even if it has never connected to the Ontology's host.

## What travels

For each distinct `atomic:prop:` used by the Drive, send the [Property identity](../schema/property-identity.md) fields under its canonical ID. These are the parent namespace, shortname and datatype. Include fields declared in `requires` or `recommends` on a readable Class even before a row uses them.

The identity fields of a hash-identified Property are publicly readable. A node can supply them from a verified cache without consulting permissions on the defining resource. Drive membership and the recipient's read rights still determine which rows contribute to the inventory. Labels, descriptions, grants and history stay with the original resource.

[Classes](../schema/classes.md), Ontologies and Collections keep their current identifiers and access rules. Their definitions travel as ordinary resources when included in the Drive. A URL alone cannot authenticate a copy of an external Class or Ontology. An external definition can therefore remain unresolved offline.

## When to send the inventory

Each node proactively sends the schema its peer needs **once per Drive per connection** when the peer supports schema exchange. A matching Drive hash or an empty row diff still allows a fresh cache to be populated. Repeated probes and live edits reuse the cache. A new connection discovers fields introduced since the previous exchange. Older peers continue to exchange data with their existing frames.

For Cloud Vault, store one shared inventory inside each encrypted checkpoint or incremental pack. Restore the inventory when opening the pack. A subsequent backup can reuse cached identities even if the original Ontology is unavailable. Older packs can lack the inventory.

## Verification

Recompute each Property ID from its three identity fields. Discard mismatches and keep valid entries in a cache keyed by ID. Verify a cached entry on lookup. A cached identity supplies datatype information without creating an editable resource or granting access to the defining Drive.

To check the result, sync an Issues Drive to an empty store and separately restore its checkpoint and a later incremental pack. With the schema host offline, both copies should resolve the same Property IDs and datatypes. A damaged definition must leave its field unresolved unless another valid copy exists.

[Implementation and wire format in #2858](https://github.com/ontola/atomic-server/pull/2858).
