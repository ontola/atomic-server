# Pinned collection-view fixtures

These are the unmodified catalog and every current or retained JavaScript bundle
from [atomic-plugins commit `7a20bbb246ac85e2333903733e1727fbd7585003`](https://github.com/ontola/atomic-plugins/tree/7a20bbb246ac85e2333903733e1727fbd7585003/views),
the companion of Atomic Server PR #2790. `provenance.json` records SHA-256 for
every copied file, including the original catalog. The catalog also records each
renderer digest used by the host. This snapshot is test data, not a production
catalog or a replacement renderer implementation. No fixture build or download
is needed during CI.

The mock serves these files beneath `/views/<revision>/`, with CORS. The
collection-frame and sandbox-dashboard specs use this local catalog by default.
`ATOMIC_VIEW_CATALOG_URL` can still select another catalog explicitly. Other
existing specs retain their empty native-view catalog. Integration catalog
overrides do not disable the local collection catalog.

The Timer v2 module contains the original bundled license notices, including
React and React DOM. Calendar's original `calendar/THIRD_PARTY_LICENSES.txt` is
included unchanged; it covers the MIT Atomic helpers and calendar dependencies.
Keep all notices and exact module bytes when refreshing the snapshot. The Timer
bundle's shared Atomic packages were built at Atomic Server `28f7dc45`, as
documented by the upstream snapshot.

To update, copy the new pinned commit's `views/catalog.json`, all modules named
by `bundle` and `releases`, and its third-party notices. Update the provenance
revision and file digests, then run `node --test
browser/e2e/scripts/view-catalog.node.mjs`. Review and run the actual collection
E2Es before accepting a new snapshot; digest checks do not prove UI correctness.
