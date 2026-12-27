//! KV-backed full-text search for [`crate::Db`].
//!
//! Indexes title (name / shortname / filename), description, and Loro document
//! body into the existing store trees so OPFS / redb / sled all get the same
//! engine. Queries AND tokens together, rank with BM25, and match a 1-edit
//! prefix-fuzzy bar (`avacado` finds `avocado`, `avo` typeahead works).
//! `"in a row"`, `-without` and `OR` are read by [`syntax`].
//! Property filters reuse the PropValSub index (exact `property:"value"`, AND).
//! Empty `q` + filters lists matching subjects (file picker, class selector).
//!
//! See `planning/local-search.md`.

use std::collections::{hash_map::Entry, HashMap, HashSet};

use futures::FutureExt;

use crate::{
    client::search::SearchOpts,
    db::{
        kv_store::{KeyReader, ValueReader},
        prop_val_sub_index::find_in_prop_val_sub_index,
        snapshot_backfill::SEARCH_REBUILD_PENDING_KEY,
        trees::{Method, Operation, Transaction, Tree},
        Db,
    },
    errors::AtomicResult,
    urls, Resource, Storelike, Subject, Value,
};

mod fuzzy;
mod keys;
mod syntax;
mod tokenize;

pub use fuzzy::{min_prefix_levenshtein, one_edits};
pub use tokenize::tokenize;

use keys::{
    decode_doc, decode_tf, doc_id, encode_doc, encode_tf, posting_from_key, posting_key,
    posting_prefix, posting_typeahead_prefix, search_trees, trigram_key, trigram_prefix, DocId,
    DocToken, Field, SearchDoc, SEARCH_INDEX_VERSION_KEY,
};

/// A ranked hit from [`query`].
#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit {
    pub subject: Subject,
    pub score: f32,
}

const BM25_K1: f32 = 1.2;
const BM25_B: f32 = 0.75;
/// Typical title+description length in tokens. Used as avgdl; per-doc `dl`
/// still length-normalizes. Good enough that we don't need a `SearchMeta` tree.
const AVGDL: f32 = 32.0;
/// How much a document directly in the drive gains (half its score); one level
/// deeper gains half of that, then a third. Enough to put a project above the
/// items in it that carry its name. The whole range (1.5) stays below the gap
/// between an exact title and a prefix (10 to 6, see [`Field::boost`]), so on
/// title alone a better match far down still beats a lesser one at the top.
const DEPTH_BOOST: f32 = 0.5;
const DEFAULT_LIMIT: u32 = 30;
/// Stored texts one query reads to check words in a row. A read decodes the
/// whole document, about 0.8 ms at 1650 words, so this many take a quarter of
/// a second (`bench_words_in_a_row_in_document_bodies`).
const MAX_PHRASE_READS: usize = 300;
const MAX_PARENT_WALK: usize = crate::hierarchy::MAX_PARENT_DEPTH;
/// Generate the full 1-edit neighborhood (and prefix-scan it) up to this
/// token length. Longer tokens use trigrams + verify.
const EDIT_GEN_MAX_LEN: usize = 12;
/// Shorter tokens are matched as a prefix only. The one-edit neighbourhood of
/// two letters reaches most of the vocabulary (`se` → every term starting
/// with `s`, `e`, `?e` or `s?`), each a scan of its own: 30-35 ms per
/// keystroke on a store with 1000 AI chats (`lib/tests/stress_chats.rs`),
/// for matches that type-ahead finds anyway one letter later.
const MIN_FUZZY_LEN: usize = 3;

/// From this length a token is also looked for inside longer words, for
/// languages that write compounds as one word: Dutch `begroting` finds
/// `meerjarenbegroting`. Shorter tokens are inside too many unrelated words.
const MIN_INSIDE_LEN: usize = 5;
/// The most such longer words of one token. Each is a lookup of its own.
const MAX_INSIDE_TERMS: usize = 1000;

/// Terms shorter than this are never looked up through trigrams. A one-edit
/// match of a token longer than [`EDIT_GEN_MAX_LEN`] cannot be shorter than
/// this; a compound can, and is then not found by its last part.
const TRIGRAM_MIN_TERM_LEN: usize = EDIT_GEN_MAX_LEN;

/// Index (or re-index) a resource into the FTS trees.
/// Skips commits and documents with no searchable text. Only the postings that
/// differ from what is stored for the same subject are written.
pub fn index_resource(
    store: &Db,
    resource: &Resource,
    transaction: &mut Transaction,
) -> AtomicResult<()> {
    if skip_resource(resource) {
        return Ok(());
    }

    let subject = resource.get_subject().pure_id();
    let id = doc_id(&subject);
    let previous = load_doc_by_id(store, id, true)?;

    let fields = extract_fields(store, resource);
    if fields.iter().all(|(_, text)| text.is_empty()) {
        if let Some(previous) = previous {
            remove_doc(id, &previous, transaction);
        }
        return Ok(());
    }

    let drive = resource
        .get_drive()
        .map(|d| doc_id(&d.pure_id()))
        .unwrap_or_default();
    let parent = resource
        .get(urls::PARENT)
        .ok()
        .map(|v| doc_id(&Subject::from(v.to_string()).pure_id()))
        .unwrap_or_default();

    let mut tokens: Vec<DocToken> = Vec::new();
    let mut field_lens = [0u32; 3];

    for (field, text) in fields {
        if text.is_empty() {
            continue;
        }
        let list = tokenize(&text);
        field_lens[field as usize] = list.len() as u32;
        let mut tf: HashMap<String, u32> = HashMap::new();
        for token in list {
            *tf.entry(token).or_insert(0) += 1;
        }
        let mut entries: Vec<(String, u32)> = tf.into_iter().collect();
        entries.sort();
        for (token, count) in entries {
            tokens.push((field as u8, token, count));
        }
    }

    let old: HashMap<(u8, &str), u32> = previous
        .as_ref()
        .map(|p| {
            p.tokens
                .iter()
                .map(|(f, t, tf)| ((*f, t.as_str()), *tf))
                .collect()
        })
        .unwrap_or_default();
    let new_keys: HashSet<(u8, &str)> = tokens.iter().map(|(f, t, _)| (*f, t.as_str())).collect();

    for (field_id, token) in old.keys() {
        if !new_keys.contains(&(*field_id, *token)) {
            transaction.push(Operation {
                tree: Tree::SearchPostings,
                method: Method::Delete,
                key: posting_key(Field::from_u8(*field_id).unwrap_or(Field::Title), token, id),
                val: None,
            });
        }
    }

    let mut new_terms: HashSet<&str> = HashSet::new();
    for (field_id, token, tf) in &tokens {
        if old.get(&(*field_id, token.as_str())) == Some(tf) {
            continue;
        }
        transaction.push(Operation {
            tree: Tree::SearchPostings,
            method: Method::Insert,
            key: posting_key(Field::from_u8(*field_id).unwrap_or(Field::Title), token, id),
            val: Some(encode_tf(*tf)),
        });
        if token.chars().count() >= TRIGRAM_MIN_TERM_LEN {
            new_terms.insert(token.as_str());
        }
    }

    for term in new_terms {
        for gram in trigrams(term) {
            transaction.push(Operation {
                tree: Tree::SearchTrigrams,
                method: Method::Insert,
                key: trigram_key(&gram, term),
                val: Some(Vec::new()),
            });
        }
    }

    let doc = SearchDoc {
        subject,
        drive,
        parent,
        field_lens,
        tokens,
    };
    transaction.push(Operation {
        tree: Tree::SearchDocs,
        method: Method::Insert,
        key: id.to_be_bytes().to_vec(),
        val: Some(encode_doc(&doc)),
    });

    Ok(())
}

/// Index many resources, committing every `chunk` documents. Used by benches
/// and bulk rebuilds.
pub fn index_resources(store: &Db, resources: &[Resource], chunk: usize) -> AtomicResult<()> {
    let mut transaction = Transaction::new();
    let chunk = chunk.max(1);
    for (i, resource) in resources.iter().enumerate() {
        index_resource(store, resource, &mut transaction)?;
        if (i + 1) % chunk == 0 {
            store.apply_transaction(&mut transaction)?;
            transaction.clear();
        }
    }
    if !transaction.is_empty() {
        store.apply_transaction(&mut transaction)?;
    }
    Ok(())
}

/// Key prefix of the marker left for a resource whose search entries were left
/// out of a bulk write (see [`pending_marker`]).
const PENDING_PREFIX: &[u8] = b"search-pending/v1/";

/// The operation that records that `subject` still has to be indexed. A bulk
/// write of pulled resources leaves their search entries out (about three
/// quarters of everything it would write) and files one of these instead, in
/// the same transaction, so a crash loses nothing.
pub(crate) fn pending_marker(subject: &str) -> Operation {
    let mut key = PENDING_PREFIX.to_vec();
    key.extend_from_slice(subject.as_bytes());
    Operation {
        tree: Tree::PluginMeta,
        method: Method::Insert,
        key,
        val: Some(b"1".to_vec()),
    }
}

/// Index up to `limit` resources that were stored without search entries.
/// Returns how many were done; call again until it returns 0.
///
/// Safe next to other writers: a resource is read and its entries written
/// under its subject lock, so an edit made meanwhile is never overwritten by
/// entries of the version before it. A subject somebody is writing is not
/// waited for while other locks are held (it is done after the batch, alone),
/// so this cannot deadlock with a writer that takes several.
pub async fn index_pending(store: &Db, limit: usize) -> AtomicResult<usize> {
    let mut subjects = Vec::new();
    for pair in store
        .kv
        .scan_prefix_lazy(Tree::PluginMeta, PENDING_PREFIX)
        .take(limit)
    {
        let (key, _) = pair?;
        if let Ok(subject) = String::from_utf8(key[PENDING_PREFIX.len()..].to_vec()) {
            subjects.push(subject);
        }
    }

    // The key every writer locks a subject by.
    let base_domain = store.get_base_domain();
    let lock_key = |subject: &str| Subject::from_raw(subject, base_domain.as_deref()).pure_id();
    let mut busy = Vec::new();
    {
        let mut guards = Vec::with_capacity(subjects.len());
        let mut transaction = Transaction::new();
        for subject in &subjects {
            match store.subject_locks.lock(&lock_key(subject)).now_or_never() {
                Some(guard) => {
                    guards.push(guard);
                    index_one_pending(store, subject, &mut transaction).await?;
                }
                None => busy.push(subject),
            }
        }
        if !transaction.is_empty() {
            store.apply_transaction(&mut transaction)?;
        }
    }
    for subject in busy {
        let _guard = store.subject_locks.lock(&lock_key(subject)).await;
        let mut transaction = Transaction::new();
        index_one_pending(store, subject, &mut transaction).await?;
        store.apply_transaction(&mut transaction)?;
    }

    Ok(subjects.len())
}

/// The search entries of `subject` as it is stored now, and the removal of its
/// pending marker. The caller holds the subject's lock until `transaction` is
/// applied.
async fn index_one_pending(
    store: &Db,
    subject: &str,
    transaction: &mut Transaction,
) -> AtomicResult<()> {
    let subj = Subject::from_raw(subject, store.get_base_domain().as_deref());
    // A resource removed since it was filed only loses its marker: reading one
    // that is not stored asks its server for it, with the locks held.
    if store.has_stored_resource(&subj) {
        if let Ok(resource) = store.get_resource(&subj).await {
            index_resource(store, &resource, transaction)?;
        }
    }
    let mut key = PENDING_PREFIX.to_vec();
    key.extend_from_slice(subject.as_bytes());
    transaction.push(Operation {
        tree: Tree::PluginMeta,
        method: Method::Delete,
        key,
        val: None,
    });
    Ok(())
}

/// Drop every posting for `subject`. Idempotent if the subject is not indexed.
pub fn unindex_subject(
    store: &Db,
    subject: &str,
    transaction: &mut Transaction,
) -> AtomicResult<()> {
    let id = doc_id(subject);
    if let Some(doc) = load_doc_by_id(store, id, true)? {
        remove_doc(id, &doc, transaction);
    }
    Ok(())
}

fn remove_doc(id: DocId, doc: &SearchDoc, transaction: &mut Transaction) {
    for (field_id, token, _) in &doc.tokens {
        let field = Field::from_u8(*field_id).unwrap_or(Field::Title);
        transaction.push(Operation {
            tree: Tree::SearchPostings,
            method: Method::Delete,
            key: posting_key(field, token, id),
            val: None,
        });
    }
    transaction.push(Operation {
        tree: Tree::SearchDocs,
        method: Method::Delete,
        key: id.to_be_bytes().to_vec(),
        val: None,
    });
}

/// Wipe and rebuild the FTS trees from every stored resource.
pub fn build_search_index(store: &Db) -> AtomicResult<()> {
    tracing::info!("Building full-text search index");
    // A partially populated index can look ready on the next open. Leave
    // a durable restart marker until every chunk has been committed.
    store
        .kv
        .insert(Tree::PluginMeta, SEARCH_REBUILD_PENDING_KEY, b"1")?;
    for tree in search_trees() {
        store.kv.clear_tree(tree)?;
    }
    let mut transaction = Transaction::new();
    for (i, mut resource) in store.all_resources(true).enumerate() {
        attach_body(store, &mut resource);
        index_resource(store, &resource, &mut transaction)?;
        let count = i + 1;
        if transaction.len() >= 2000 || count % 100 == 0 {
            store.apply_transaction(&mut transaction)?;
            transaction.clear();
        }
        if count % 1000 == 0 {
            tracing::info!("Search index: {} resources", count);
        }
        if count % 10000 == 0 {
            store.kv.flush()?;
        }
    }
    if !transaction.is_empty() {
        store.apply_transaction(&mut transaction)?;
    }
    mark_search_ready(store)?;
    store
        .kv
        .remove(Tree::PluginMeta, SEARCH_REBUILD_PENDING_KEY)?;
    tracing::info!("Full-text search index finished");
    Ok(())
}

/// Rebuild once on stores that predate this index. New stores are filled
/// incrementally by [`index_resource`]; we only scan when the FTS trees are
/// empty but resources already exist (an upgraded file).
///
/// A store whose rows were written by a migration rather than `add_resource`
/// (see [`crate::db::snapshot_backfill::SEARCH_REBUILD_PENDING_KEY`]) is
/// rebuilt once even when it is marked ready: such a store used to get a
/// handful of entries from `bootstrap` before this check ran, which made the
/// index look present, and was then marked ready with nothing else in it.
pub fn maybe_rebuild_search_index(store: &Db) -> AtomicResult<()> {
    let pending = store
        .kv
        .get(Tree::PluginMeta, SEARCH_REBUILD_PENDING_KEY)?
        .is_some();
    if !pending
        && store
            .kv
            .get(Tree::PluginMeta, SEARCH_INDEX_VERSION_KEY)?
            .is_some()
    {
        return Ok(());
    }
    let n_search = store.kv.len(Tree::SearchDocs).unwrap_or(0);
    let n_resources = store.kv.len(Tree::Resources).unwrap_or(0);
    if (pending || n_search == 0) && n_resources > 0 {
        tracing::info!(
            "Search index missing on a store with {} resources; rebuilding",
            n_resources
        );
        #[cfg(target_arch = "wasm32")]
        file_all_as_pending(store)?;
        #[cfg(not(target_arch = "wasm32"))]
        return build_search_index(store);
    }
    mark_search_ready(store)?;
    if pending {
        store
            .kv
            .remove(Tree::PluginMeta, SEARCH_REBUILD_PENDING_KEY)?;
    }
    Ok(())
}

/// Indexing every resource at open would hold the app for a long time on a big
/// drive, so each one is only filed as pending and [`index_pending`] adds them
/// in slices once the app is up. Reads the rows lazily: a phone's store does
/// not fit in memory.
fn file_all_as_pending(store: &Db) -> AtomicResult<()> {
    let mut transaction = Transaction::new();
    for pair in store.kv.scan_prefix_lazy(Tree::Resources, b"") {
        let (key, _) = pair?;
        if let Ok(subject) = String::from_utf8(key.to_vec()) {
            transaction.push(pending_marker(&subject));
        }
        if transaction.len() >= 2000 {
            store.apply_transaction(&mut transaction)?;
            transaction.clear();
        }
    }
    if !transaction.is_empty() {
        store.apply_transaction(&mut transaction)?;
    }
    Ok(())
}

/// Drop the FTS trees and rebuild from every stored resource. Used after the
/// canonical-scheme key rewrite so postings are not left under `did:ad:`.
pub fn rebuild_search_index(store: &Db) -> AtomicResult<()> {
    build_search_index(store)
}

/// Rebuild the index once per store for a `marker` (a version tag the caller
/// owns). An index that was filled by an older build can be missing
/// resources that [`maybe_rebuild_search_index`] never notices, because it
/// only looks at an empty index. Returns whether a rebuild ran; later calls
/// with the same marker cost one key read.
pub fn rebuild_search_index_once(store: &Db, marker: &str) -> AtomicResult<bool> {
    once_per_marker(store, marker, rebuild_search_index)
}

/// [`rebuild_search_index_once`] for an app that must not wait for it: the
/// index is emptied and every resource filed for [`index_pending`], which the
/// caller then runs in the background. Search finds a resource again once its
/// turn has come. A process killed on the way continues where it was. Call it
/// before anything else writes to the store.
pub fn rebuild_search_index_later(store: &Db, marker: &str) -> AtomicResult<bool> {
    once_per_marker(store, marker, |store| {
        for tree in search_trees() {
            store.kv.clear_tree(tree)?;
        }
        file_all_as_pending(store)?;
        mark_search_ready(store)
    })
}

/// Runs `rebuild` on a store with resources, unless it ran for `marker`.
fn once_per_marker(
    store: &Db,
    marker: &str,
    rebuild: impl FnOnce(&Db) -> AtomicResult<()>,
) -> AtomicResult<bool> {
    let mut key = b"search-rebuilt/".to_vec();
    key.extend_from_slice(marker.as_bytes());
    if store.kv.get(Tree::PluginMeta, &key)?.is_some() {
        return Ok(false);
    }
    if store.kv.len(Tree::Resources).unwrap_or(0) > 0 {
        rebuild(store)?;
    }
    store.kv.insert(Tree::PluginMeta, &key, b"1")?;
    Ok(true)
}

fn mark_search_ready(store: &Db) -> AtomicResult<()> {
    store
        .kv
        .insert(Tree::PluginMeta, SEARCH_INDEX_VERSION_KEY, b"1")
}

/// Ranked full-text search over the KV index.
///
/// Empty `query_str` with no filters returns nothing. Empty `query_str` with
/// filters lists PropValSub matches (then parent-scoped), which is what the
/// file picker and class selector send.
pub fn query(store: &Db, query_str: &str, opts: &SearchOpts) -> AtomicResult<Vec<SearchHit>> {
    query_timed(store, query_str, opts).map(|(hits, _)| hits)
}

/// How a [`query`] went: where its time was spent, for `Server-Timing`, and
/// whether it got through everything.
#[derive(Debug, Clone, Copy, Default)]
pub struct QueryTimings {
    /// Walking the postings and BM25-scoring them, scope checks excluded.
    pub score: std::time::Duration,
    /// Loading candidate docs and checking scope / existence.
    pub scope: std::time::Duration,
    /// Combining tokens, weighing depth, sorting and truncating.
    pub rank: std::time::Duration,
    /// Distinct documents that matched a token (before scoping).
    pub candidates: usize,
    /// Documents that were in scope.
    pub in_scope: usize,
    /// Documents were left out unchecked, as [`MAX_PHRASE_READS`] was spent.
    pub incomplete: bool,
}

/// [`query`], also reporting how it went.
pub fn query_timed(
    store: &Db,
    query_str: &str,
    opts: &SearchOpts,
) -> AtomicResult<(Vec<SearchHit>, QueryTimings)> {
    let mut timings = QueryTimings::default();
    let syntax::ParsedQuery { any_of, none } = syntax::parse(query_str);
    let filter_pairs = opts_filter_pairs(opts);
    let filter_set = if filter_pairs.is_empty() {
        None
    } else {
        Some(subjects_matching_filters(store, &filter_pairs)?)
    };

    let limit = opts.limit.unwrap_or(DEFAULT_LIMIT) as usize;
    let parents: Vec<String> = opts
        .parents
        .clone()
        .unwrap_or_default()
        .into_iter()
        .map(|p| Subject::from(p).pure_id())
        .collect();

    let mut excluded: HashSet<DocId> = HashSet::new();
    let mut phrases = PhraseCheck {
        store,
        excluded: Vec::new(),
        reads_left: MAX_PHRASE_READS,
        refused: false,
    };
    for words in none {
        let docs = docs_with_words(store, &words)?;
        if words.len() == 1 {
            excluded.extend(docs);
        } else {
            phrases.excluded.push((words, docs));
        }
    }

    if any_of.is_empty() {
        let Some(mut allowed) = filter_set else {
            return Ok((Vec::new(), timings));
        };
        allowed.retain(|subject| !excluded.contains(&doc_id(subject)));
        let trashed = opts.include_trashed;
        let hits = filter_only_hits(store, allowed, &parents, limit, trashed, &mut phrases)?;
        timings.incomplete = phrases.refused;
        return Ok((hits, timings));
    }

    let n_docs = store.kv.len(Tree::SearchDocs).unwrap_or(0) as f32;
    if n_docs == 0.0 {
        return Ok((Vec::new(), timings));
    }

    let allowed_ids: Option<HashSet<DocId>> = filter_set
        .as_ref()
        .map(|allowed| allowed.iter().map(|s| doc_id(s)).collect());
    let mut candidates = Candidates::new(store, parents, allowed_ids, opts.include_trashed);

    let started = web_time::Instant::now();
    let mut ranking = std::time::Duration::ZERO;
    // (score, alternative, document)
    let mut scored: Vec<(f32, usize, DocId)> = Vec::new();
    for (alternative, words) in any_of.iter().enumerate() {
        let per_token = score_words(store, words, n_docs, &mut candidates)?;
        let combining = web_time::Instant::now();
        // AND: a doc must score on every query token.
        'docs: for id in per_token[0].keys() {
            if excluded.contains(id) {
                continue;
            }
            let mut score = 0.0;
            for map in &per_token {
                let Some(add) = map.get(id) else {
                    continue 'docs;
                };
                score += add;
            }
            score *= candidates.depth_boost(*id)?;
            scored.push((score, alternative, *id));
        }
        ranking += combining.elapsed();
    }

    let sorting = web_time::Instant::now();
    let mut scored: Vec<(f32, &str, usize, DocId)> = scored
        .into_iter()
        .filter_map(|(score, alternative, id)| {
            Some((score, candidates.subject(id)?, alternative, id))
        })
        .collect();
    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.cmp(b.1))
    });
    let mut taken: HashSet<DocId> = HashSet::new();
    let mut hits: Vec<SearchHit> = Vec::new();
    for (score, subject, alternative, id) in scored {
        if hits.len() >= limit {
            break;
        }
        if taken.contains(&id) || !phrases.allow(id, subject, &any_of[alternative].exact) {
            continue;
        }
        taken.insert(id);
        hits.push(SearchHit {
            subject: Subject::from(subject.to_string()),
            score,
        });
    }
    ranking += sorting.elapsed();

    timings.rank = ranking;
    timings.scope = candidates.spent;
    timings.score = started
        .elapsed()
        .saturating_sub(timings.rank + timings.scope);
    timings.candidates = candidates.seen.len();
    timings.in_scope = candidates.seen.values().filter(|c| c.is_some()).count();
    timings.incomplete = phrases.refused;
    Ok((hits, timings))
}

/// Per word: document -> best score for that word. Only documents that pass the
/// scope filter are scored (and have their length read); a term's document
/// frequency still counts every posting, so the scores of surviving documents
/// are exactly what an unscoped run would give them.
fn score_words(
    store: &Db,
    words: &syntax::Words,
    n_docs: f32,
    candidates: &mut Candidates,
) -> AtomicResult<Vec<HashMap<DocId, f32>>> {
    // One or two letters typed: only titles. A prefix that short matches a
    // large part of every body's vocabulary, whose postings cost 7-10 ms per
    // keystroke on a store of 1000 AI chats, and title hits outrank body hits
    // anyway; the next letter searches everything.
    let tokens = &words.tokens;
    let short = tokens.len() == 1 && tokens[0].chars().count() < MIN_FUZZY_LEN;
    let fields: &[Field] = if short && words.exact.is_empty() {
        &[Field::Title]
    } else {
        &Field::ALL
    };
    let mut per_token = Vec::with_capacity(tokens.len());
    for token in tokens {
        per_token.push(score_token(store, token, n_docs, fields, candidates)?);
    }
    // Quoted words count only as they are spelled.
    for phrase in &words.exact {
        let spelled = docs_with_words(store, phrase)?;
        per_token[0].retain(|id, _| spelled.contains(id));
    }
    Ok(per_token)
}

/// The documents with exactly these `words`, all in the same field.
fn docs_with_words(store: &Db, words: &[String]) -> AtomicResult<HashSet<DocId>> {
    let mut found = HashSet::new();
    for field in Field::ALL {
        let mut in_field: Option<HashSet<DocId>> = None;
        for word in words {
            let mut ids = HashSet::new();
            for pair in store
                .kv
                .scan_prefix(Tree::SearchPostings, &posting_prefix(field, word))
            {
                let (key, _) = pair?;
                ids.extend(posting_from_key(&key, field).map(|(_, id)| id));
            }
            if let Some(so_far) = &in_field {
                ids.retain(|id| so_far.contains(id));
            }
            in_field = Some(ids);
        }
        found.extend(in_field.unwrap_or_default());
    }
    Ok(found)
}

/// The index has no word positions, so words in a row are looked up in the
/// text itself, for as many documents as one query may read.
struct PhraseCheck<'a> {
    store: &'a Db,
    /// Words left out, with the documents that may have them in a row.
    excluded: Vec<(Vec<String>, HashSet<DocId>)>,
    reads_left: usize,
    /// A document was left out because no reads were left for it.
    refused: bool,
}

impl PhraseCheck<'_> {
    /// Whether the document has all `required` phrases and none of the
    /// excluded ones. No when that takes a read and none are left.
    fn allow(&mut self, id: DocId, subject: &str, required: &[Vec<String>]) -> bool {
        let mut required = required.iter().filter(|words| words.len() > 1).peekable();
        let mut excluded = self
            .excluded
            .iter()
            .filter(|(_, docs)| docs.contains(&id))
            .peekable();
        if required.peek().is_none() && excluded.peek().is_none() {
            return true;
        }
        if self.reads_left == 0 {
            self.refused = true;
            return false;
        }
        self.reads_left -= 1;
        let text = StoredText::read(self.store, subject);
        required.all(|words| text.has(words)) && !excluded.any(|(words, _)| text.has(words))
    }
}

/// Give a resource read from its stored row what [`body_text`] reads: a
/// document's body is only in its snapshot.
fn attach_body(store: &Db, resource: &mut Resource) {
    if let Some(snapshot) = store.get_loro_snapshot(resource.get_subject()) {
        resource.insert_propval_raw(urls::LORO_UPDATE.into(), Value::LoroDoc(snapshot));
    }
}

/// The words of a stored resource per field, in order.
struct StoredText(Vec<Vec<String>>);

impl StoredText {
    fn read(store: &Db, subject: &str) -> Self {
        let Ok(mut resource) = store.get_resource_shallow(&Subject::from(subject)) else {
            return Self(Vec::new());
        };
        attach_body(store, &mut resource);
        let fields = extract_fields(store, &resource);
        Self(fields.iter().map(|(_, text)| tokenize(text)).collect())
    }

    fn has(&self, words: &[String]) -> bool {
        self.0
            .iter()
            .any(|field| field.windows(words.len()).any(|w| w == words))
    }
}

/// A candidate document that passed scoping.
struct Candidate {
    subject: String,
    parent: DocId,
    title_len: f32,
    /// Of all fields together.
    len: f32,
}

impl Candidate {
    /// The length a match in `field` is weighed by. A title only by its own:
    /// a long description does not make the name a lesser match.
    fn len_for(&self, field: Field) -> f32 {
        match field {
            Field::Title => self.title_len,
            Field::Description | Field::Body => self.len,
        }
    }
}

/// Decides, once per document, whether a posting hit may be returned:
/// it must pass the property filters, sit under `parents` and still exist.
/// Memoized, so the document row is read once however many terms and query
/// tokens post it, and ancestors and out-of-drive parent walks are shared.
struct Candidates<'a> {
    store: &'a Db,
    read_doc: ValueReader<'a>,
    resource_exists: KeyReader<'a>,
    parents: Vec<String>,
    scope_ids: HashSet<DocId>,
    allowed: Option<HashSet<DocId>>,
    seen: HashMap<DocId, Option<Candidate>>,
    /// Ancestor rows read while walking parents.
    doc_cache: HashMap<DocId, SearchDoc>,
    /// Outcome of either ancestor walk, per (drive, parent).
    walk_cache: HashMap<(DocId, DocId), bool>,
    /// See [`Candidates::levels`].
    levels: HashMap<DocId, Option<u32>>,
    /// Hides what sits in the Trash; `None` when trashed items are wanted.
    trash: Option<TrashScreen<'a>>,
    spent: std::time::Duration,
}

impl<'a> Candidates<'a> {
    fn new(
        store: &'a Db,
        parents: Vec<String>,
        allowed: Option<HashSet<DocId>>,
        include_trashed: bool,
    ) -> Self {
        let scope_ids: HashSet<DocId> = parents.iter().map(|p| doc_id(p)).collect();
        let trash = (!include_trashed).then(|| TrashScreen::new(store, &parents));
        Self {
            store,
            read_doc: store.kv.value_reader(Tree::SearchDocs),
            resource_exists: store.kv.key_reader(Tree::Resources),
            parents,
            scope_ids,
            allowed,
            seen: HashMap::new(),
            doc_cache: HashMap::new(),
            walk_cache: HashMap::new(),
            levels: HashMap::new(),
            trash,
            spent: std::time::Duration::ZERO,
        }
    }

    /// The length to weigh a match in `field` by, when `id` may be returned.
    fn len_of(&mut self, id: DocId, field: Field) -> AtomicResult<Option<f32>> {
        if let Some(known) = self.seen.get(&id) {
            return Ok(known.as_ref().map(|c| c.len_for(field)));
        }
        let started = web_time::Instant::now();
        let verdict = self.judge(id)?;
        self.spent += started.elapsed();
        let len = verdict.as_ref().map(|c| c.len_for(field));
        self.seen.insert(id, verdict);
        Ok(len)
    }

    fn subject(&self, id: DocId) -> Option<&str> {
        self.seen.get(&id)?.as_ref().map(|c| c.subject.as_str())
    }

    /// What the score of a returned document is multiplied by for being near
    /// the top of its drive: 1.5 directly in it, 1.25 one level deeper.
    fn depth_boost(&mut self, id: DocId) -> AtomicResult<f32> {
        let Some(Some(candidate)) = self.seen.get(&id) else {
            return Ok(1.0);
        };
        Ok(match self.levels(candidate.parent)? {
            Some(depth) => 1.0 + DEPTH_BOOST / depth.max(1) as f32,
            None => 1.0,
        })
    }

    /// The number of rows from `id` up to and including the drive, so the
    /// depth of what is in `id`; 0 for no parent. `None` when unknown: a row is
    /// missing, or the chain loops or is too long. Remembered for each row
    /// passed, so siblings cost one lookup.
    fn levels(&mut self, id: DocId) -> AtomicResult<Option<u32>> {
        let mut passed = Vec::new();
        let mut node = id;
        let mut levels = loop {
            if node == 0 {
                break Some(0);
            }
            if let Some(known) = self.levels.get(&node) {
                break *known;
            }
            if passed.len() == MAX_PARENT_WALK {
                break None;
            }
            // Unknown until the walk is done, which also ends a loop.
            self.levels.insert(node, None);
            passed.push(node);
            let doc = match self.doc_cache.entry(node) {
                Entry::Occupied(known) => known.into_mut(),
                Entry::Vacant(free) => free.insert(
                    (self.read_doc)(&node.to_be_bytes())?
                        .map(|bytes| decode_doc(&bytes, false))
                        .unwrap_or_default(),
                ),
            };
            if doc.subject.is_empty() {
                break None;
            }
            node = doc.parent;
        };
        for node in passed.into_iter().rev() {
            levels = levels.map(|n| n + 1);
            self.levels.insert(node, levels);
        }
        Ok(levels)
    }

    fn judge(&mut self, id: DocId) -> AtomicResult<Option<Candidate>> {
        if let Some(allowed) = &self.allowed {
            if !allowed.contains(&id) {
                return Ok(None);
            }
        }
        let Some(bytes) = (self.read_doc)(&id.to_be_bytes())? else {
            return Ok(None);
        };
        let doc = decode_doc(&bytes, false);
        if doc.subject.is_empty() {
            return Ok(None);
        }
        if !self.parents.is_empty() && !self.in_parents(&doc)? {
            return Ok(None);
        }
        // An entry whose resource is gone (left behind by an interrupted
        // write, or by a store older than the unindex-on-destroy) would
        // otherwise be listed and then fail to open.
        // SearchDocs stores pure ids. Only legacy rows need a new key to
        // match the canonical Resources spelling used by has_resource_locally.
        let canonical = crate::identifiers::starts_with_legacy_scheme(&doc.subject)
            .then(|| crate::identifiers::canonicalize_scheme(&doc.subject));
        let key = canonical.as_deref().unwrap_or(&doc.subject);
        if !(self.resource_exists)(key.as_bytes()).unwrap_or(false) {
            return Ok(None);
        }
        if let Some(trash) = &mut self.trash {
            if trash.hides(&doc, &mut self.doc_cache)? {
                return Ok(None);
            }
        }
        let len = doc.field_lens.iter().sum::<u32>();
        Ok(Some(Candidate {
            parent: doc.parent,
            title_len: doc.field_lens[Field::Title as usize] as f32,
            len: if len == 0 { AVGDL } else { len as f32 },
            subject: doc.subject,
        }))
    }

    fn in_parents(&mut self, doc: &SearchDoc) -> AtomicResult<bool> {
        // Test the hit itself before sharing an ancestor decision with siblings.
        if self.parents.contains(&doc.subject)
            || (doc.drive != 0 && self.scope_ids.contains(&doc.drive))
        {
            return Ok(true);
        }
        // Unlike filter-only hits, these always have a SearchDoc. A zero
        // parent means there is no chain to walk (common for vocabulary).
        if doc.parent == 0 {
            return Ok(false);
        }
        let key = (doc.drive, doc.parent);
        if let Some(known) = self.walk_cache.get(&key) {
            return Ok(*known);
        }
        // An ancestor with no searchable text can be absent from the index.
        let verdict =
            indexed_parent_in_scope(doc, &self.scope_ids, self.store, &mut self.doc_cache)?
                || resource_in_parents(self.store, &doc.subject, &self.parents)?;
        self.walk_cache.insert(key, verdict);
        Ok(verdict)
    }
}

fn opts_filter_pairs(opts: &SearchOpts) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if let Some(map) = &opts.filters {
        for (key, value) in map {
            if !value.is_empty() {
                out.push((key.clone(), value.clone()));
            }
        }
    }
    if let Some(pairs) = &opts.filter_pairs {
        for (key, value) in pairs {
            if !value.is_empty() {
                out.push((key.clone(), value.clone()));
            }
        }
    }
    out
}

/// Parse the HTTP `filters=` string: exact `property:"value"` pairs joined
/// by ` AND `. Property URLs are taken literally — there is no query
/// language and no special-character escaping.
pub fn parse_search_filters(filters: &str) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    let mut rest = filters;
    while !rest.is_empty() {
        let (clause, next) = split_filter_clause(rest);
        rest = next;
        if let Some(pair) = parse_filter_clause(clause) {
            pairs.push(pair);
        }
    }
    pairs
}

fn split_filter_clause(input: &str) -> (&str, &str) {
    let mut in_quotes = false;
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] as char {
            '"' => in_quotes = !in_quotes,
            ' ' if !in_quotes && input[i..].starts_with(" AND ") => {
                return (&input[..i], &input[i + 5..]);
            }
            _ => {}
        }
        i += 1;
    }
    (input, "")
}

fn parse_filter_clause(clause: &str) -> Option<(String, String)> {
    let clause = clause.trim();
    if clause.is_empty() {
        return None;
    }
    // `:"` is the delimiter so property URLs (`https://…`) stay intact.
    let idx = clause.find(":\"")?;
    let key = clause[..idx].trim();
    let rest = &clause[idx + 2..];
    let end = rest.find('"').unwrap_or(rest.len());
    let value = rest[..end].trim();
    if key.is_empty() || value.is_empty() {
        return None;
    }
    Some((key.to_string(), value.to_string()))
}

fn subjects_matching_filters(
    store: &Db,
    pairs: &[(String, String)],
) -> AtomicResult<HashSet<String>> {
    let mut result: Option<HashSet<String>> = None;
    for (prop, val) in pairs {
        let value = Value::String(val.clone());
        let mut set = HashSet::new();
        for atom in find_in_prop_val_sub_index(store, prop, Some(&value)) {
            set.insert(atom?.subject.to_string());
        }
        result = Some(match result {
            None => set,
            Some(prev) => prev.intersection(&set).cloned().collect(),
        });
    }
    Ok(result.unwrap_or_default())
}

fn filter_only_hits(
    store: &Db,
    allowed: HashSet<String>,
    parents: &[String],
    limit: usize,
    include_trashed: bool,
    phrases: &mut PhraseCheck,
) -> AtomicResult<Vec<SearchHit>> {
    let mut doc_cache: HashMap<DocId, SearchDoc> = HashMap::new();
    let scope_ids: HashSet<DocId> = parents.iter().map(|p| doc_id(p)).collect();
    let mut trash = (!include_trashed).then(|| TrashScreen::new(store, parents));
    let mut subjects: Vec<String> = allowed.into_iter().collect();
    subjects.sort();
    // With several parents, hits come in the order of `parents`: the class
    // picker asks for `[drive, other drives…, atomicdata.dev]` and lists the
    // user's own classes first. That needs every subject's rank, so only a
    // single scope can stop at `limit`.
    let ranked = parents.len() > 1;
    let mut found: Vec<(usize, String)> = Vec::new();
    for subject in subjects {
        let rank = if ranked {
            let mut rank = None;
            for (i, parent) in parents.iter().enumerate() {
                let one = std::slice::from_ref(parent);
                let ids = HashSet::from([doc_id(parent)]);
                if subject_in_parents(store, &subject, one, &ids, &mut doc_cache)? {
                    rank = Some(i);
                    break;
                }
            }
            match rank {
                Some(rank) => rank,
                None => continue,
            }
        } else {
            if !parents.is_empty()
                && !subject_in_parents(store, &subject, parents, &scope_ids, &mut doc_cache)?
            {
                continue;
            }
            0
        };
        if let Some(trash) = &mut trash {
            // A subject without a search row (no searchable text) is judged
            // from its resource instead.
            let doc = load_doc(store, doc_id(&subject), &mut doc_cache)?;
            let hidden = if doc.subject.is_empty() {
                trash.hides_resource(&subject)
            } else {
                trash.hides(&doc, &mut doc_cache)?
            };
            if hidden {
                continue;
            }
        }
        if !ranked && !phrases.allow(doc_id(&subject), &subject, &[]) {
            continue;
        }
        found.push((rank, subject));
        if !ranked && found.len() >= limit {
            break;
        }
    }
    // Stable: alphabetical within each parent.
    found.sort_by_key(|(rank, _)| *rank);
    Ok(found
        .into_iter()
        // Several parents: only now is it known which come first.
        .filter(|(_, subject)| !ranked || phrases.allow(doc_id(subject), subject, &[]))
        .take(limit)
        .map(|(_, subject)| SearchHit {
            subject: Subject::from(subject),
            score: 1.0,
        })
        .collect())
}

fn subject_in_parents(
    store: &Db,
    subject: &str,
    parents: &[String],
    scope_ids: &HashSet<DocId>,
    cache: &mut HashMap<DocId, SearchDoc>,
) -> AtomicResult<bool> {
    let id = doc_id(subject);
    let doc = load_doc(store, id, cache)?;
    if parents.iter().any(|p| p == subject)
        || (doc.drive != 0 && scope_ids.contains(&doc.drive))
        || indexed_parent_in_scope(&doc, scope_ids, store, cache)?
    {
        return Ok(true);
    }
    // Not in SearchDocs (no searchable text) — walk the resource itself.
    resource_in_parents(store, subject, parents)
}

fn resource_in_parents(store: &Db, subject: &str, parents: &[String]) -> AtomicResult<bool> {
    let mut current = subject.to_string();
    let mut seen = HashSet::new();
    for _ in 0..MAX_PARENT_WALK {
        if !seen.insert(current.clone()) {
            break;
        }
        if parents.iter().any(|p| p == &current) {
            return Ok(true);
        }
        let Ok(resource) = store.get_resource_shallow(&current.as_str().into()) else {
            break;
        };
        if let Some(drive) = resource.get_drive() {
            let drive_id = drive.pure_id();
            if parents
                .iter()
                .any(|p| p == &drive_id || p == drive.as_str())
            {
                return Ok(true);
            }
        }
        let parent = resource
            .get(urls::PARENT)
            .ok()
            .map(|v| Subject::from(v.to_string()).pure_id())
            .unwrap_or_default();
        if parent.is_empty() {
            break;
        }
        if parents.contains(&parent) {
            return Ok(true);
        }
        current = parent;
    }
    Ok(false)
}

/// Hides search hits that sit in their drive's Trash folder.
///
/// Walks the same indexed ancestor rows (`SearchDoc.parent`) as the parent
/// scoping does, through the shared row cache, so a hit costs no extra reads
/// once its ancestors are loaded. An ancestor without a row (no searchable
/// text) sends the walk to the resources instead, as scoping does.
///
/// A walk that meets one of the search's own `parents` before the Trash means
/// the search is scoped inside the Trash (the Trash view): nothing is hidden.
struct TrashScreen<'a> {
    store: &'a Db,
    /// Search scope, as pure ids.
    scope: Vec<String>,
    scope_ids: HashSet<DocId>,
    /// Drive row id -> (Trash folder row id, Trash folder pure id).
    drive_trash: HashMap<DocId, Option<(DocId, String)>>,
}

impl<'a> TrashScreen<'a> {
    fn new(store: &'a Db, parents: &[String]) -> Self {
        Self {
            store,
            scope: parents.to_vec(),
            scope_ids: parents.iter().map(|p| doc_id(p)).collect(),
            drive_trash: HashMap::new(),
        }
    }

    /// The Trash folder of the drive with row id `drive`, if it has one.
    fn trash_of(
        &mut self,
        drive: DocId,
        cache: &mut HashMap<DocId, SearchDoc>,
        fallback_subject: &str,
    ) -> AtomicResult<Option<(DocId, String)>> {
        if let Some(known) = self.drive_trash.get(&drive) {
            return Ok(known.clone());
        }
        let mut drive_subject = load_doc(self.store, drive, cache)?.subject;
        if drive_subject.is_empty() {
            // A drive with no searchable text has no row: ask the resource.
            drive_subject = self
                .store
                .get_resource_shallow(&fallback_subject.into())
                .ok()
                .and_then(|r| r.get_drive())
                .map(|d| d.pure_id())
                .unwrap_or_default();
        }
        let trash = if drive_subject.is_empty() {
            None
        } else {
            crate::trash::peek_trash_folder(self.store, &drive_subject)
                .map(|t| Subject::from(t).pure_id())
                .map(|t| (doc_id(&t), t))
        };
        self.drive_trash.insert(drive, trash.clone());
        Ok(trash)
    }

    /// Whether the indexed document sits in the Trash (and so is hidden).
    fn hides(
        &mut self,
        doc: &SearchDoc,
        cache: &mut HashMap<DocId, SearchDoc>,
    ) -> AtomicResult<bool> {
        if doc.drive == 0 {
            return Ok(false);
        }
        let Some((trash_id, trash)) = self.trash_of(doc.drive, cache, &doc.subject)? else {
            return Ok(false);
        };
        let mut seen = HashSet::new();
        let mut node = doc.clone();
        for _ in 0..MAX_PARENT_WALK {
            if node.parent == 0 {
                return Ok(false);
            }
            if self.scope_ids.contains(&node.parent) {
                return Ok(false);
            }
            if node.parent == trash_id {
                return Ok(true);
            }
            if !seen.insert(node.parent) {
                return Ok(false);
            }
            let next = load_doc(self.store, node.parent, cache)?;
            if next.subject.is_empty() {
                // No row for this ancestor (rare): walk the resources.
                return Ok(self.resource_walk(&doc.subject, &trash));
            }
            node = next;
        }
        Ok(false)
    }

    /// Whether the resource itself (no search row) sits in the Trash.
    fn hides_resource(&mut self, subject: &str) -> bool {
        let Some(drive) = self
            .store
            .get_resource_shallow(&subject.into())
            .ok()
            .and_then(|r| r.get_drive())
        else {
            return false;
        };
        let Some(trash) = crate::trash::peek_trash_folder(self.store, drive.as_str())
            .map(|t| Subject::from(t).pure_id())
        else {
            return false;
        };
        self.resource_walk(subject, &trash)
    }

    /// Walks the resources' `parent` chain from `subject`.
    fn resource_walk(&self, subject: &str, trash: &str) -> bool {
        let mut seen = HashSet::new();
        let mut current = Subject::from(subject).pure_id();
        for _ in 0..MAX_PARENT_WALK {
            if !seen.insert(current.clone()) {
                return false;
            }
            let Ok(resource) = self.store.get_resource_shallow(&current.as_str().into()) else {
                return false;
            };
            let Some(parent) = resource
                .get(urls::PARENT)
                .ok()
                .map(|v| Subject::from(v.to_string()).pure_id())
            else {
                return false;
            };
            if self.scope.contains(&parent) {
                return false;
            }
            if parent == trash {
                return true;
            }
            current = parent;
        }
        false
    }
}

fn score_token(
    store: &Db,
    q: &str,
    n_docs: f32,
    fields: &[Field],
    candidates: &mut Candidates,
) -> AtomicResult<HashMap<DocId, f32>> {
    let mut scores: HashMap<DocId, f32> = HashMap::new();
    for_each_posting_list(store, q, fields, |field, term, postings| {
        let boost = field.boost(classify_match(q, term));
        // Document frequency is global, before filtering candidates by scope.
        let df = postings.len() as u32;
        let idf = ((n_docs - df as f32 + 0.5) / (df as f32 + 0.5) + 1.0).ln();
        for &(id, tf) in postings {
            let Some(dl) = candidates.len_of(id, field)? else {
                continue;
            };
            let tf_norm = (tf as f32 * (BM25_K1 + 1.0))
                / (tf as f32 + BM25_K1 * (1.0 - BM25_B + BM25_B * (dl / AVGDL)));
            let add = boost * idf * tf_norm;
            scores.entry(id).and_modify(|s| *s += add).or_insert(add);
        }
        Ok(())
    })?;

    Ok(scores)
}

#[derive(Clone, Copy)]
enum MatchKind {
    Exact,
    Prefix,
    Fuzzy,
    Inside,
}

impl Field {
    fn boost(self, kind: MatchKind) -> f32 {
        match (self, kind) {
            (Field::Title, MatchKind::Exact) => 10.0,
            (Field::Title, MatchKind::Prefix) => 6.0,
            (Field::Title, MatchKind::Fuzzy) => 4.0,
            (Field::Title, MatchKind::Inside) => 3.0,
            (Field::Description | Field::Body, MatchKind::Exact) => 2.0,
            (Field::Description | Field::Body, MatchKind::Prefix) => 1.5,
            (Field::Description | Field::Body, MatchKind::Fuzzy) => 1.0,
            (Field::Description | Field::Body, MatchKind::Inside) => 0.75,
        }
    }
}

fn classify_match(query: &str, term: &str) -> MatchKind {
    if term == query {
        MatchKind::Exact
    } else if term.starts_with(query) {
        MatchKind::Prefix
    } else if term.contains(query) {
        MatchKind::Inside
    } else {
        MatchKind::Fuzzy
    }
}

/// Sorted, disjoint ranges covering the same terms as the original query
/// and all of its one-edit variants. For example, "av" covers "avo" as well.
fn edit_prefixes(q: &str) -> Vec<String> {
    let mut prefixes: Vec<_> = one_edits(q).into_iter().collect();
    prefixes.push(q.to_owned());
    prefixes.sort_unstable();
    prefixes.dedup_by(|next, prev| next.starts_with(prev.as_str()));
    prefixes
}

/// Seek to the first actual posting at or after the next requested prefix.
/// All intervening prefixes are empty, except possibly the last one: the
/// ranges are disjoint, so only that prefix can contain the key we found.
fn scan_edit_prefixes(
    store: &Db,
    field: Field,
    mut prefixes: &[String],
    mut scan: impl FnMut(Field, &[u8]) -> AtomicResult<()>,
) -> AtomicResult<()> {
    while let Some(first) = prefixes.first() {
        let start = posting_typeahead_prefix(field, first);
        let Some((key, _)) = store
            .kv
            .range_page(Tree::SearchPostings, start, vec![field as u8 + 1], 1)?
            .pop()
        else {
            break;
        };
        let suffix = &key[1..];
        let past = prefixes.partition_point(|p| p.as_bytes() <= suffix);
        let candidate = &prefixes[past - 1];
        if suffix.starts_with(candidate.as_bytes()) {
            scan(field, &posting_typeahead_prefix(field, candidate))?;
        }
        prefixes = &prefixes[past..];
    }
    Ok(())
}

/// Postings for a given field and term are contiguous. Score each run once,
/// without reopening the tree for every term matched by the prefix.
fn for_each_posting_list(
    store: &Db,
    q: &str,
    fields: &[Field],
    mut visit: impl FnMut(Field, &str, &[(DocId, u32)]) -> AtomicResult<()>,
) -> AtomicResult<()> {
    let mut postings = Vec::new();
    let mut current = String::new();
    let mut scan = |field, prefix: &[u8]| -> AtomicResult<()> {
        for pair in store.kv.scan_prefix(Tree::SearchPostings, prefix) {
            let (key, val) = pair?;
            let Some((term, id)) = posting_from_key(&key, field) else {
                continue;
            };
            if current != term {
                if !postings.is_empty() {
                    visit(field, &current, &postings)?;
                    postings.clear();
                }
                current.clear();
                current.push_str(term);
            }
            postings.push((id, decode_tf(&val)));
        }
        if !postings.is_empty() {
            visit(field, &current, &postings)?;
            postings.clear();
        }
        Ok(())
    };

    let len = q.chars().count();
    let mut inside = terms_with_inside(store, q)?;
    if (MIN_FUZZY_LEN..=EDIT_GEN_MAX_LEN).contains(&len) {
        let prefixes = edit_prefixes(q);
        inside.retain(|term| !prefixes.iter().any(|p| term.starts_with(p.as_str())));
        for &field in fields {
            scan_edit_prefixes(store, field, &prefixes, &mut scan)?;
        }
    } else if len > 0 {
        for &field in fields {
            scan(field, &posting_typeahead_prefix(field, q))?;
        }
    }
    if len > EDIT_GEN_MAX_LEN {
        let mut terms = HashSet::new();
        collect_trigram_candidates(store, q, &mut terms)?;
        inside.retain(|term| !terms.contains(&(Field::Title as u8, term.clone())));
        for (field_id, term) in terms {
            let field = Field::from_u8(field_id).unwrap_or(Field::Title);
            if !term.starts_with(q) || !fields.contains(&field) {
                scan(field, &posting_prefix(field, &term))?;
            }
        }
    }
    for term in &inside {
        for &field in fields {
            scan(field, &posting_prefix(field, term))?;
        }
    }
    Ok(())
}

/// The long terms with `q` after their start.
fn terms_with_inside(store: &Db, q: &str) -> AtomicResult<Vec<String>> {
    let mut terms = Vec::new();
    if q.chars().count() < MIN_INSIDE_LEN {
        return Ok(terms);
    }
    let gram: String = q.chars().take(3).collect();
    for pair in store
        .kv
        .scan_prefix(Tree::SearchTrigrams, &trigram_prefix(&gram))
    {
        let (key, _) = pair?;
        terms.extend(
            term_from_trigram_key(&key, &gram)
                .filter(|term| !term.starts_with(q) && term.contains(q)),
        );
        if terms.len() == MAX_INSIDE_TERMS {
            break;
        }
    }
    Ok(terms)
}

fn collect_trigram_candidates(
    store: &Db,
    q: &str,
    out: &mut HashSet<(u8, String)>,
) -> AtomicResult<()> {
    let grams = trigrams(q);
    if grams.is_empty() {
        return Ok(());
    }
    let mut counts: HashMap<String, usize> = HashMap::new();
    for gram in &grams {
        for pair in store
            .kv
            .scan_prefix(Tree::SearchTrigrams, &trigram_prefix(gram))
        {
            let (key, _) = pair?;
            if let Some(term) = term_from_trigram_key(&key, gram) {
                *counts.entry(term).or_insert(0) += 1;
            }
        }
    }
    let required = grams.len().saturating_sub(3).max(1);
    for (term, n) in counts {
        if n >= required && min_prefix_levenshtein(q, &term) <= 1 {
            for field in Field::ALL {
                out.insert((field as u8, term.clone()));
            }
        }
    }
    Ok(())
}

fn skip_resource(resource: &Resource) -> bool {
    let subject = resource.get_subject();
    if subject.is_commit_did() {
        return true;
    }
    if subject.as_str().contains("/commits/") {
        return true;
    }
    resource.is_native()
}

fn extract_fields(store: &Db, resource: &Resource) -> Vec<(Field, String)> {
    let mut title = title_text(resource);
    let mut description = description_text(resource);
    if title.is_empty() || description.is_empty() {
        let (own_title, own_description) = ontology_text(store, resource);
        if title.is_empty() {
            title = own_title;
        }
        if description.is_empty() {
            description = own_description;
        }
    }
    let body = body_text(resource);
    vec![
        (Field::Title, title),
        (Field::Description, description),
        (Field::Body, body),
    ]
}

/// Shortnames of an ontology's own Properties that count as a title, best
/// first, and as a description.
const TITLE_SHORTNAMES: [&str; 2] = ["name", "title"];
const DESCRIPTION_SHORTNAMES: [&str; 1] = ["description"];

/// Title and description from an ontology's own Properties. An ontology made
/// from JSON Schema (`ensure_ontology`) gives `name` a content-addressed
/// `atomic:prop:` Property of its own rather than the core `name`, so a
/// person or project named through it would otherwise have no searchable
/// text at all. The Property must be in the store when the resource is
/// indexed; it is, for an ontology in the same drive, which is written first.
fn ontology_text(store: &Db, resource: &Resource) -> (String, String) {
    let mut title: Option<(usize, String)> = None;
    let mut description = String::new();
    for (property, value) in resource.get_propvals() {
        if !crate::property_identity::is_property_id(property) {
            continue;
        }
        let text = stringy(value);
        if text.is_empty() {
            continue;
        }
        let Ok(propvals) = store.get_propvals(&crate::identifiers::canonicalize_scheme(property))
        else {
            continue;
        };
        let Some(Value::Slug(shortname) | Value::String(shortname)) = propvals.get(urls::SHORTNAME)
        else {
            continue;
        };
        if let Some(rank) = TITLE_SHORTNAMES.iter().position(|s| s == shortname) {
            if title.as_ref().is_none_or(|(best, _)| rank < *best) {
                title = Some((rank, text));
            }
        } else if DESCRIPTION_SHORTNAMES.contains(&shortname.as_str()) {
            description = text;
        }
    }
    (title.map(|(_, t)| t).unwrap_or_default(), description)
}

fn title_text(resource: &Resource) -> String {
    if let Ok(v) = resource.get(urls::NAME) {
        return stringy(v);
    }
    if let Ok(v) = resource.get(urls::SHORTNAME) {
        return stringy(v);
    }
    if let Ok(v) = resource.get(urls::FILENAME) {
        return stringy(v);
    }
    String::new()
}

fn description_text(resource: &Resource) -> String {
    resource
        .get(urls::DESCRIPTION)
        .ok()
        .map(stringy)
        .unwrap_or_default()
}

/// The text of a document's body, or the text a client read from a File
/// (`textContent`).
fn body_text(resource: &Resource) -> String {
    if let Ok(Value::String(text)) = resource.get(urls::TEXT_CONTENT) {
        return text.clone();
    }
    if let Some(doc) = resource.loaded_state_doc() {
        let text = doc.extract_document_plain_text();
        if !text.is_empty() {
            return text;
        }
    }
    // `set_unsafe` materializes a properties-only live doc, after which
    // `materialized_state` prefers that over the `loroUpdate` propval. A
    // snapshot stored as `LORO_UPDATE` can still carry `documentContent`.
    if let Ok(Value::LoroDoc(snapshot)) = resource.get(urls::LORO_UPDATE) {
        if let Ok(doc) = crate::loro::AtomicLoroDoc::from_snapshot(snapshot) {
            return doc.extract_document_plain_text();
        }
    }
    String::new()
}

fn stringy(value: &Value) -> String {
    match value {
        Value::String(s) | Value::Markdown(s) | Value::Slug(s) | Value::Date(s) | Value::Uri(s) => {
            s.clone()
        }
        Value::LocalizedText(map) => map.values().cloned().collect::<Vec<_>>().join(" "),
        Value::AtomicUrl(_)
        | Value::ResourceArray(_)
        | Value::NestedResource(_)
        | Value::LoroDoc(_) => String::new(),
        other => other.to_string(),
    }
}

fn trigrams(term: &str) -> Vec<String> {
    let chars: Vec<char> = term.chars().collect();
    if chars.len() < 3 {
        return if chars.is_empty() {
            Vec::new()
        } else {
            vec![term.to_string()]
        };
    }
    chars.windows(3).map(|w| w.iter().collect()).collect()
}

fn term_from_trigram_key(key: &[u8], gram: &str) -> Option<String> {
    let prefix = trigram_prefix(gram);
    if key.len() <= prefix.len() {
        return None;
    }
    String::from_utf8(key[prefix.len()..].to_vec()).ok()
}

fn load_doc(
    store: &Db,
    id: DocId,
    cache: &mut HashMap<DocId, SearchDoc>,
) -> AtomicResult<SearchDoc> {
    if let Some(doc) = cache.get(&id) {
        return Ok(doc.clone());
    }
    let doc = load_doc_by_id(store, id, false)?.unwrap_or_default();
    cache.insert(id, doc.clone());
    Ok(doc)
}

fn load_doc_by_id(store: &Db, id: DocId, with_tokens: bool) -> AtomicResult<Option<SearchDoc>> {
    Ok(store
        .kv
        .get(Tree::SearchDocs, &id.to_be_bytes())?
        .map(|bytes| decode_doc(&bytes, with_tokens)))
}

fn indexed_parent_in_scope(
    doc: &SearchDoc,
    scope_ids: &HashSet<DocId>,
    store: &Db,
    cache: &mut HashMap<DocId, SearchDoc>,
) -> AtomicResult<bool> {
    let mut seen = HashSet::new();
    let mut node = doc.clone();
    for _ in 0..MAX_PARENT_WALK {
        if node.parent == 0 || !seen.insert(node.parent) {
            break;
        }
        if scope_ids.contains(&node.parent) {
            return Ok(true);
        }
        node = load_doc(store, node.parent, cache)?;
    }
    Ok(false)
}

#[cfg(test)]
mod tests;
