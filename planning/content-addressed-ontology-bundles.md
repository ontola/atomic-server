# Content-addressed ontology bundles

**Status:** Proposal for architectural discussion (2026-12-08). No runtime behavior is implemented by this document. The companion draft specification is [Content-addressed ontology bundles](../docs/src/schema/content-addressed-ontology-bundles.md).

## Goal

Define a common manifest, verifier and installer for portable Atomic schemas. Generators may consume OpenAPI Documents (OADs) enriched by OpenAPI Overlays, or publish directly from a data module’s own schema and application contract. Independently installed copies of the same source produce the same identifiers; applications can pin a schema revision, distribute it with their data, and resolve it offline. This proposal extends the existing immutable Property identity and Class constraint model. It does not replace existing editable Classes or general drive ownership.

The upstream inputs are [openapi-directory](https://github.com/ontola/openapi-directory), [atomic-plugins](https://github.com/ontola/atomic-plugins), and this repository. The OAD example is the pinned [GitHub Issues 1.1.4 document](https://github.com/ontola/openapi-directory/blob/9c5cfb87b3f8b64e11069373a73e3fc85de0de5e/APIs/github.com/github-issues/1.1.4/openapi.yaml).

## Proposed model

### Property identity and `classtype`

Keep the current Property identity input (`ontology`, `shortname`, `datatype`) unchanged for existing Properties. Add an optional `classtype` input only for a new identity version. The proposed v2 input is JCS of the normalized object, with absent `classtype` omitted (not `null`), and BLAKE3 derive-key context `atomic property identity v2`. A present value is either a normalized absolute Class identifier or a validated symbolic reference such as `#user`. The ID remains `atomic:prop:{lowercase-hex}`. V1 IDs are verified only with v1; they are never reinterpreted as v2. Whether to mint a v2 ID or use the existing v1 encoding when `classtype` is absent remains open.

The ontology namespace is a stable logical source identity, not a bundle revision, URL to a particular OAD commit, or drive-local resource. For GitHub Issues, a candidate is `https://github.com/ontola/openapi-directory/APIs/github.com/github-issues/1.1.4` or a dedicated stable URI derived from this OAD identity; choosing the canonical URI is open. The OAD's own API server (`https://api.github.com`) is not the ontology namespace.

Properties remain independent of Classes. `classtype: "#user"` hashes as the literal symbol; it does not dereference and substitute a Class hash. When the property is used by a bundle, the bundle's Class-name mapping resolves the symbol. This keeps Property identity stable when the `user` Class changes, and allows recursion.

For bundled Properties and content-addressed Classes, the canonical hash input excludes the parent atom. The ontology namespace comes from the source definition. Installation parents each Property and Class to the drive-bound Ontology instance for that revision. Existing v1 Properties retain their parent-derived namespace.

Installing the same bundle on two drives gives identical term IDs but distinct installation parents. A store currently has one resource per subject with one parent. Overwriting that parent on a second installation would change which drive includes the term in sync and backup. How to represent both placements remains open: candidates include per-installation parent metadata and a drive-owned membership resource pointing to the global definition. Each drive must remain independently restorable.

### Class identity

Introduce immutable content-addressed Class definitions alongside editable Classes. A Class representation contains its normalized stable ontology namespace, local shortname, canonical required and recommended Property IDs, intrinsic Class definition fields, and contextual constraints. Its references to Properties are IDs; it never embeds Property bodies. Its ID is `atomic:class:{lowercase-hex}` computed over JCS with a domain-separated BLAKE3 derive-key context such as `atomic class identity v1`.

The exact field set, which descriptive fields belong in identity, how set-valued lists are ordered/deduplicated, and the identifier prefix need review before standardization. The proposed representation treats all validation-affecting fields as identity-bearing and excludes mutable labels/descriptions. It includes the ontology namespace and local shortname to prevent a class definition from being transplanted into another vocabulary without changing its ID. Existing editable Class subjects and their semantics remain supported; they are not silently converted or frozen.

### Bundle identity and resolution

A bundle is an immutable manifest containing (1) the stable logical ontology namespace, (2) a mapping from local Class names to Class IDs, and (3) the complete referenced Class and Property definitions. Its ID is `atomic:ontology-bundle:{lowercase-hex}` over JCS manifest bytes using a separate BLAKE3 derive-key context, proposed as `atomic ontology bundle identity v1`. Definitions are addressed by their own IDs; the bundle hash changes when a mapping or member changes, while an unchanged Property or Class can be reused.

The consumer selects a bundle explicitly by its bundle ID from a standalone app’s schema pin, a versioned data contract, or the installed app resource. Resolution is performed only against that selected bundle's mapping. No “latest” lookup, global name fallback, or resolution against the Property's source namespace is permitted. Two revisions coexist under their distinct IDs. Historical validation requires retaining the applicable pin with the data or its schema context. A bare Property ID leaves a symbolic target ambiguous. An incompatible change in meaning requires a fresh identity, for example a new shortname, even when the datatype stays the same. Publish discoverable lineage and any conversion lens as separate resources naming the source and destination revisions.

The bundle is the closure boundary for offline resolution: all referenced Properties and Classes must be present, all content hashes must verify, and every symbolic `#name` must resolve in that bundle. Missing members, hash mismatches, duplicate normalized names, and unresolved symbols reject installation atomically. Absolute Class references bypass the mapping but must resolve to a verified definition included in or explicitly available to the bundle; whether external absolute references should be permitted is open.

### Constraints on Properties and Classes

Today, `classtype` and the `class` constraint live on the source Class. Proposal: permit an intrinsic `classtype` on a Property identity as the target Class requirement for all uses, while retaining Class-level contextual constraints for additional per-use restrictions. For example, a reusable `assignee` Property may intrinsically target `#user`; a particular Class may further restrict values or add other constraints.

This changes the current decision that all constraints are contextual and outside Property identity ([`class-constraints-and-forms.md`](class-constraints-and-forms.md)). Because `classtype` is load-bearing for interpretation and affects identity, it cannot be an editable annotation. Existing v1 Properties retain their current IDs and behavior; readers continue to honor Class-level `class` constraints. During migration, implementations should combine intrinsic and contextual restrictions as an intersection, never allow a contextual constraint to weaken the Property's intrinsic target. The precise behavior when both point at different or related Classes, and whether multiple intrinsic target Classes are needed, remain open questions.

### Publishing and installation

Any producer can publish immutable manifests at `bundles/<hash>.json` on a static host. A mutable index can advertise new hashes while preserving old revision URLs. A mirror serves the same identity, and continued availability depends on retaining copies.

For the OAD producer, `atomic-plugins` generates bundles deterministically and publishes them on GitHub Pages under `https://ontola.github.io/atomic-plugins/ontology/generated/`, with `properties/<hash>`, `classes/<hash>`, `bundles/<hash>.json`, and human-readable source indexes. Each generated source index preserves provenance to the exact OAD and overlays. The IAP catalog entry links the OAD, overlays, and generated bundle and pins the exact bundle hash.

On installation, the app verifies the downloaded bundle and creates an Ontology resource for that revision with the drive’s default Ontology as its parent. The revision resource carries the complete manifest, including the Class mapping and term definitions. The app records the exact bundle ID it uses. Ordinary drive sync delivers the revision resource to peers, where a bundle-aware reader can verify and materialize the terms under their global IDs offline. Each drive owns its own revision resource. The logical namespace used for hashing stays independent of that resource’s subject and parent.

### Mechanical generation from OpenAPI

The OpenAPI generator preserves source field names as Property shortnames, applying only the slug normalization Atomic requires. It does not rename `title` to `name`, align fields to schema.org, infer meaning, or use generated semantic descriptions. Only explicit relationship declarations in enriched OADs create entity links; a JSON Schema `$ref` alone does not assert that a field is an Atomic resource relationship. Explicit overlay declarations take precedence according to a deterministic, versioned generator contract. The exact overlay vocabulary and conflict rules are open.

## GitHub Issues example

**Actual OAD excerpts** (from the pinned OAD):

```yaml
components:
  schemas:
    issue:
      type: object
      properties:
        title: { type: string }
        state:
          type: string
          enum: [open, closed]
        user:
          $ref: '#/components/schemas/user'
    user:
      type: object
      properties:
        login: { type: string }
```

These excerpts show source names and a schema reference. They do not by themselves establish that `user` is a linked Atomic resource; that relationship must be explicitly declared by an enriched OAD/overlay.

**Illustrative proposed schema** (hash strings are placeholders, not computed vectors):

```json
{
  "property": {
    "ontology": "https://example.invalid/ontology/github-issues/1.1.4",
    "shortname": "title",
    "datatype": "https://atomicdata.dev/datatypes/string"
  },
  "propertyId": "atomic:prop:<title-property-hash>"
}
```

If the overlay declares `user` as a resource relationship, a Property can use a contextual target:

```json
{
  "ontology": "https://example.invalid/ontology/github-issues/1.1.4",
  "shortname": "user",
  "datatype": "https://atomicdata.dev/datatypes/atomicURL",
  "classtype": "#user"
}
```

An illustrative Issue Class refers only to Property IDs:

```json
{
  "ontology": "https://example.invalid/ontology/github-issues/1.1.4",
  "shortname": "issue",
  "requires": ["atomic:prop:<title-property-hash>"],
  "recommends": [
    "atomic:prop:<state-property-hash>",
    "atomic:prop:<user-property-hash>"
  ],
  "constraints": {
    "atomic:prop:<state-property-hash>": { "enum": ["open", "closed"] }
  }
}
```

The bundle maps local names to stable Class IDs and carries the definitions:

```json
{
  "ontology": "https://example.invalid/ontology/github-issues/1.1.4",
  "classes": { "issue": "atomic:class:<issue-hash>", "user": "atomic:class:<user-hash>" },
  "definitions": {
    "classes": ["<complete issue and user definitions>"],
    "properties": ["<complete referenced Property definitions>"]
  }
}
```

The `user` Class may have a `followers` Property whose `classtype` is `#user`. The Property ID hashes the symbol, not the Class ID, so this recursive edge is resolvable without a circular hash dependency. Mutual references between `issue` and `user` work the same way.

If a later revision changes only the `user` Class, it gets a new Class ID and the bundle gets a new ID and mapping. An unchanged `title` Property and `issue` Class are reused if their definitions did not change; `followers` retains its Property ID because `#user` remains the same symbol. Both bundle manifests remain installable side by side.

## Acceptance criteria

- A Ponder Source data module emits its bundle and adapter term IDs from its JSON Schema, RDF mappings and application contract. It publishes the bundle on its own static host. A standalone app and a Drive app pin that revision and install it through the same verifier as IAP. After Drive sync a fresh replica resolves the definitions offline with identical IDs.
- Independent generators produce identical IDs for identical normalized inputs.
- Legacy v1 Property IDs still verify, and existing editable Classes continue to work.
- Recursive and mutually referencing Classes resolve without cyclic hash dependencies.
- Verification rejects malformed or incorrect hashes, missing members, and unresolved symbolic references before installation.
- Multiple pinned bundle revisions coexist without implicit latest selection.
- Installation and peer materialization work offline, preserving global identifiers.
- OAD and overlay provenance is retained, and generation performs no semantic translation.

## Questions for review

- Which stable logical namespace URI should represent a given OAD identity, and how should source versioning be expressed?
- Should v2 Property IDs be new even when optional `classtype` is absent, or should a compatibility encoding preserve v1 IDs for the no-classtype case?
- Which fields belong in Class identity, and what canonical ordering applies to required/recommended properties and constraints?
- Are intrinsic and contextual class constraints intersected, and how should class inheritance or multiple target classes behave?
- Can a bundle reference an absolute Class outside its included verified closure?
- Which ordinary Class and Property resources, if any, should the installer also expose to older peers? Those peers can receive the drive-owned Ontology but cannot unpack its manifest or resolve symbolic targets. A link to a global term alone does not replicate its definition.
- What exact enriched OAD overlay vocabulary declares relationships and resolves conflicts?
