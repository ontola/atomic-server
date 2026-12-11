{{#title Atomic Data: Content-addressed ontology bundles}}
# Content-addressed ontology bundles

_Status: proposed draft for architectural discussion. This proposal is not implemented and does not change the current requirements for Atomic Properties, Classes, constraints, or ontology bundle installation._

This proposal describes immutable, verifiable ontology revisions that any schema producer can publish. One producer generates these revisions from OpenAPI Documents (OADs) enriched with OpenAPI Overlays. It proposes content-addressed Properties, Classes, and bundle manifests so independently generated schemas can share identifiers, coexist by revision, and travel with data through Atomic Sync.

The full design rationale, migration discussion, GitHub Issues example, and open questions are in the [planning proposal](https://github.com/ontola/atomic-server/blob/97b4de9bde772c53723870f52ce3388d5159ca27/planning/content-addressed-ontology-bundles.md).

## Current behavior

The current [Property identity](property-identity.md) hashes the ontology namespace, shortname, and datatype under `atomic property identity v1`. `classtype` and validation constraints are not part of that identity. Current [Classes](classes.md) are editable resources, and target Class constraints are contextual to a Class. Current [ontology bundle installation](classes.md#shipping-an-ontology-with-an-app) seeds local resources without commits or sync.

## Proposed Property identity extension

Retain v1 verification unchanged. Define a v2 identity format for Properties that specify `classtype`, using canonical JSON (JCS) and BLAKE3 derive-key context `atomic property identity v2`. The v2 object may include the normalized `classtype` as a symbolic reference such as `#user` or as an absolute Class identifier. A symbolic reference is hashed literally and resolved only in the consuming bundle's Class mapping. It is not replaced by a Class hash before hashing.

The compatibility policy for v2 Properties without `classtype` is unresolved. The proposal must select either an always-versioned v2 identity or a canonical fallback to v1 when no new field is present before implementation. No existing Property identifier may be reinterpreted.

For bundled Properties and content-addressed Classes, the canonical hash input excludes the parent atom. The ontology namespace comes from the source definition. Installation parents each Property and Class to the drive-bound Ontology instance for that revision. Existing v1 Properties retain their parent-derived namespace.

Installing the same bundle on two drives gives identical term IDs but distinct installation parents. A store currently has one resource per subject with one parent. Overwriting that parent on a second installation would change which drive includes the term in sync and backup. How to represent both placements remains open: candidates include per-installation parent metadata and a drive-owned membership resource pointing to the global definition. Each drive must remain independently restorable.

## Proposed Class and bundle identities

Use the [shared Class identity](https://github.com/ontola/atomic-server/pull/2387). Hash the normalized ontology, shortname and sorted required Property IDs using JCS and the BLAKE3 derive-key context `atomic class identity v1`. The bundle manifest carries recommendations and contextual constraints. Changing a recommendation or constraint changes the bundle hash while preserving the Class ID. Adding a required Property changes both hashes. Since symbolic Class references remain text in Property definitions, Classes can refer to themselves or one another without cyclic hashes.

A content-addressed ontology bundle includes a stable logical ontology namespace, a local-name-to-Class-ID mapping, and the complete definitions needed to verify and resolve its Classes and Properties. Its own hash identifies one exact revision. Consumers select the bundle by exact ID; no latest-revision fallback is defined. The bundle manifest format and canonical ordering of its metadata remain under discussion; see the [design proposal](https://github.com/ontola/atomic-server/blob/97b4de9bde772c53723870f52ce3388d5159ca27/planning/content-addressed-ontology-bundles.md#proposed-model).

## Proposed resolution and verification

Resolve `#user` against the Class mapping of the explicitly selected bundle. Absolute Class identifiers name a specific Class. Installation verifies every member hash and rejects incomplete closures, duplicate normalized names, malformed definitions, or unresolved symbols atomically. Multiple bundle revisions can coexist because their IDs differ.

The precise policy for absolute references outside the bundle's included definitions remains an open question. Until that is settled, implementations should not fetch an unresolved term implicitly during offline installation.

For historical validation, preserve the bundle pin with the data or its versioned schema context. Two apps on one drive can use the same Property ID while their pins resolve `#user` to different Class revisions. Given only that Property ID, a validator must report the missing context. When a producer gives a field an incompatible meaning, it must mint a distinct identity, for example by choosing a new shortname. A separately discoverable mapping or lens can relate the old and new IDs and record lineage between revisions.

## Proposed Property versus Class constraints

Permit an intrinsic target `classtype` on an immutable Property, while retaining Class-level contextual constraints. Existing Properties retain their v1 IDs and Class constraints. The proposal suggests that intrinsic and contextual target constraints can only narrow the allowed values together, but the exact rules for incompatible or multiple Class constraints need architectural agreement. See [Class constraints, and what they mean for forms](https://github.com/ontola/atomic-server/blob/2a7fc8b41f6a221f3f471dd17b2f8f5fcea256ff/planning/class-constraints-and-forms.md) for the earlier decision that constraints live on the Class.

## Proposed generated publication and sync

A publisher can serve a manifest at `bundles/<hash>.json` on any static host. An index can advertise the current revision. Apps pin the hash and verify the fetched manifest, including when a mirror serves it. Publishers retain earlier revisions at their original paths. A replica that needs continued offline access keeps its verified copy.

For example, a Ponder Source data module could emit a manifest from its JSON Schema, RDF mappings and application data contract, and export the Property and Class IDs for its adapters. A standalone app and a Drive app could pin that hash and use the same installer as the Integration API Proxy. The module needs only a static host. The logical ontology namespace stays stable when the publication URL changes.

For the OAD producer, the proposed publication location is `https://ontola.github.io/atomic-plugins/ontology/generated/`, with hash-addressed Property and Class entries, bundle JSON manifests, and readable source indexes. The Integration API Proxy catalog entry links its OAD, overlays, and exact bundle revision.

On installation, the app verifies the downloaded bundle and creates an Ontology resource for that revision with the drive’s default Ontology as its parent. The revision resource carries the complete manifest, including the Class mapping and term definitions. The app records the exact bundle ID it uses. Ordinary drive sync delivers the revision resource to peers, where a bundle-aware reader can verify and materialize the terms under their global IDs offline. Each drive owns its own revision resource. The logical namespace used for hashing stays independent of that resource’s subject and parent.

## OpenAPI generation boundary

The OpenAPI generator preserves source field names, except for required Atomic slug normalization. It performs no semantic translation, generated semantic labeling, or schema.org alignment. Entity relationships require explicit declarations from enriched OADs; `$ref` alone is not enough. This is separate from future ontology translation through lenses.

All sections on this page are proposals for discussion. They should become normative only after the open architecture questions are resolved and a follow-on implementation is approved.
