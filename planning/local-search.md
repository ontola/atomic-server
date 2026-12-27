# Local full-text search (KV inverted index)

Status: **Landed.** The engine lives in `atomic_lib::search` on redb / sled /
BTreeMap (OPFS and desktop share it). Hosted `atomic-server` `/search` is a
thin adapter over the same engine. The browser talks to it through
`ClientDb.search` and merges with `/search` when online (covers OPFS lag).

## Why

Dropping the embedded Actix server from Tauri (see
[`atomic-lib-runtime.md`](./atomic-lib-runtime.md)) also dropped mmap-Tantivy.
OPFS never had it. MiniSearch was an in-memory name/description/shortname
index rebuilt lazily — that JS path is gone. Local search is the product
path, not a fallback. Tantivy is gone from the server too: one engine
everywhere.

The bar is prefix typeahead + document text + persistence + 1-edit
prefix-fuzzy (`avacado` finds `avocado` and `avo` typeahead works), plus
exact `property:"value"` filters for the file picker and class selector.

## Shape

```text
atomic_lib::search::query(db, q, SearchOpts) -> [SearchHit]
index_resource / unindex_subject on every apply_commit + add_resource_opts
```

Trees (names in `lib/src/db/trees.rs`):

| Tree | Key | Value |
| --- | --- | --- |
| `SearchPostings` | `field_id \|\| token \|\| 0x00 \|\| doc_id` | tf (varint) |
| `SearchDocs` | `doc_id` | subject, drive and parent ids, field lengths, tokens with tf |
| `SearchTrigrams` | `trigram \|\| 0x00 \|\| term` | empty (candidate generation, terms of 12+ chars only) |

`doc_id` is the first 8 bytes of blake3 of the subject: no counter to keep, so
batches, replays and rebuilds agree. The subject lives once, in the document
row. The token list in that row is what a re-index diffs against and what a
delete drops, so an edit writes only the postings that changed. Trigrams are
only read for query tokens longer than 12 characters, and a one-edit match of
such a token is at least 12 characters long, so shorter terms get none.

Layout v2 (1 Oct 2026) replaced postings keyed by the full subject plus a
separate token tree: on a 10k-resource drive the search trees went from about
14 MB to about 3 MB. A store of the v1 layout drops its old tables on open and
is re-indexed (the browser files every resource as pending and indexes them in
slices once the app is up).

Fields: title (name / shortname / filename), description, body: the Loro
document (`AtomicLoroDoc::extract_document_plain_text`) or a File's
`textContent`, the text the uploading client read from it (#477; no client in
this repo writes it yet). Commits are skipped.

Query: tokenize, AND tokens, BM25 with title exact 10 / prefix 6 / fuzzy 4,
description/body lower. A title match is normalised by the length of the title
alone, a description or body match by that of all fields together. The total is
multiplied by `1 + 0.5 / depth`: 1.5 directly in the drive (or without a
parent), 1.25 one level deeper. The depth comes from `SearchDocs.parent` at
query time, only for documents that match every token, and is remembered per
parent. An ancestor without a row, or a loop, gives no boost. Parent/drive
scope walks `SearchDocs.parent` / `drive`, falling back to the resource when it
has no searchable text.

Filters: AND of exact property-value pairs, served from the existing
`PropValSub` index (same `{property}-{value}-{subject}` collections already
use). Empty `q` + filters lists those subjects (file picker `isA:File`,
class selector, ontology panel). The HTTP `filters=` string is exact
`property:"value"` pairs joined by ` AND `. No query language.

Fuzzy:

1. Always prefix-scan the original token (typeahead).
2. Tokens of length 2–12: generate the 1-edit neighborhood and prefix-scan
   each variant.
3. Longer tokens: trigram candidates, then
   `min_prefix_levenshtein(q, term) ≤ 1`.

Query syntax (`lib/src/search/syntax.rs`): `"words in a row"`, `-word`,
`-"some words"` and `OR` between alternatives. Quoted and left-out words match
as spelled, without typos or prefixes. The index stores no word positions:
words in a row are checked in the stored text, best hits first, until there are
enough. Only documents with all those words in one field are read, and at most
`MAX_PHRASE_READS` per query; past that, a document that needs a read is not
returned, and the search is reported as incomplete (`QueryTimings::incomplete`,
`onIncomplete` in `Store.search`, a line on the search page). `/search` reports
it only to an agent that may read every one of the given `parents`: the reads
are counted before any rights check. An unclosed quote is ignored, so typing one is harmless.

Inside longer words: a token of 5+ letters also matches terms of 12+ that
contain it (Dutch `begroting` finds `meerjarenbegroting`), through the trigram
rows that exist for long terms anyway, at most 1000 terms per token and ranked
last. Shorter compounds are not found by their last part.

Not in this engine: distance 2, stemming, phrase positions, brackets, Lucene
query language. Table `contains` still planned via this index.

## Upgrade

Opening a store that has resources but no search trees rebuilds the index
once (`PluginMeta` key `search_index_v1`). New writes index incrementally.
`Db::build_index` and `--rebuild-indexes search` also reindex FTS.

## Remaining

- Table `contains` through this engine (`planning/table-view-filters.md`).
- Flutter `AtomicNode::search` wiring in the bridge.

## Result excerpts

- [x] Derive a bounded title/description/document excerpt for visible results.
- [x] Show the matched field and emphasize the matching text in the search overlay.
- [x] Cover exact, prefix, and one-edit fuzzy excerpt selection in Vitest.
- [x] Regressions: prefer exact/prefix tokens over fuzzy tokens, preserve
      Unicode source offsets, require token boundaries, and cap long matches.

Excerpts are browser-derived context, not engine-provided match positions or
proof that every query term matches this field. Exact paragraph navigation is
not implemented. Keep matching semantics aligned with the KV tokenizer.
