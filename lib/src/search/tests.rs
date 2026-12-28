use std::collections::HashMap;

use crate::{client::search::SearchOpts, urls, Db, Resource, Storelike, Value};
use ntest::timeout;

use super::{body_text, index_resource, query, unindex_subject};

#[test]
fn body_text_reuses_live_state_and_preserves_snapshot_fallback() {
    let doc = crate::loro::AtomicLoroDoc::new();
    doc.doc()
        .get_text("documentContent")
        .insert(0, "original body")
        .unwrap();
    doc.doc().commit();
    let snapshot = doc.export_snapshot();

    // A shallow resource only carries bytes; indexing must still read its body.
    let mut shallow = Resource::new("atomic:search-shallow".into());
    shallow.insert_propval_raw(urls::LORO_UPDATE.into(), Value::LoroDoc(snapshot.clone()));
    assert_eq!(body_text(&shallow), "original body");

    // Sync imports hold both a loaded doc and the snapshot it came from.
    let mut live = Resource::new("atomic:search-live".into());
    live.apply_state_doc_with_snapshot(doc, snapshot.clone())
        .unwrap();
    assert_eq!(body_text(&live), "original body");
    let vv = live.loaded_state_doc().unwrap().oplog_vv();
    assert_eq!(body_text(&live), "original body");
    assert_eq!(live.loaded_state_doc().unwrap().oplog_vv(), vv);
    live.live_doc()
        .unwrap()
        .doc()
        .get_text("documentContent")
        .insert(0, "updated ")
        .unwrap();
    assert_eq!(body_text(&live), "updated original body");

    // Legacy setters can create a properties-only live doc beside body bytes.
    let mut legacy = Resource::new("atomic:search-legacy".into());
    legacy
        .set_unsafe(urls::NAME.into(), Value::String("Title".into()))
        .unwrap();
    legacy.insert_propval_raw(urls::LORO_UPDATE.into(), Value::LoroDoc(snapshot));
    assert_eq!(body_text(&legacy), "original body");
    legacy.insert_propval_raw(urls::LORO_UPDATE.into(), Value::LoroDoc(vec![0]));
    assert_eq!(body_text(&legacy), "");
    assert_eq!(body_text(&Resource::new("atomic:search-empty".into())), "");
}

#[test]
fn body_text_preserves_prosemirror_precedence_in_loaded_state() {
    let doc = crate::loro::AtomicLoroDoc::new();
    doc.doc()
        .get_text("documentContent")
        .insert(0, "legacy body")
        .unwrap();
    let pm = doc.doc().get_map("doc");
    pm.insert("nodeName", "doc").unwrap();
    let children = pm
        .insert_container("children", loro::LoroList::new())
        .unwrap();
    let paragraph = children.insert_container(0, loro::LoroMap::new()).unwrap();
    paragraph.insert("nodeName", "paragraph").unwrap();
    paragraph
        .insert_container("children", loro::LoroList::new())
        .unwrap()
        .insert(0, "rich text body")
        .unwrap();
    doc.commit();
    let mut resource = Resource::new("atomic:search-prosemirror".into());
    resource.apply_state_doc(doc).unwrap();
    assert_eq!(body_text(&resource), "rich text body");
}

// Diagnostic only: no timing assertion, signing, storage or network work.
// Run with `cargo test -p atomic_lib --features db-redb --lib
// search::tests::measure_body_text_state_reuse -- --ignored --nocapture`.
#[test]
#[ignore]
fn measure_body_text_state_reuse() {
    type Extractor = fn(&Resource) -> String;
    fn previous_body_text(resource: &Resource) -> String {
        if let Some(snapshot) = resource.materialized_state() {
            if let Ok(doc) = crate::loro::AtomicLoroDoc::from_snapshot(&snapshot) {
                let text = doc.extract_document_plain_text();
                if !text.is_empty() {
                    return text;
                }
            }
        }
        if let Ok(Value::LoroDoc(snapshot)) = resource.get(urls::LORO_UPDATE) {
            if let Ok(doc) = crate::loro::AtomicLoroDoc::from_snapshot(snapshot) {
                return doc.extract_document_plain_text();
            }
        }
        String::new()
    }

    for has_body in [false, true] {
        let doc = crate::loro::AtomicLoroDoc::new();
        doc.set_property(urls::NAME, &Value::String("Fixture title".into()))
            .unwrap();
        if has_body {
            doc.doc()
                .get_text("documentContent")
                .insert(0, &"searchable document text ".repeat(100))
                .unwrap();
        }
        doc.commit();
        let mut resource = Resource::new("atomic:search-measure".into());
        resource.apply_state_doc(doc).unwrap();
        assert_eq!(previous_body_text(&resource), body_text(&resource));
        for round in 0..4 {
            let paths: [(&str, Extractor); 2] = if round % 2 == 0 {
                [("previous", previous_body_text), ("reuse", body_text)]
            } else {
                [("reuse", body_text), ("previous", previous_body_text)]
            };
            for (name, extract) in paths {
                let start = std::time::Instant::now();
                for _ in 0..2_000 {
                    std::hint::black_box(extract(std::hint::black_box(&resource)));
                }
                eprintln!(
                    "body={has_body} round={round} {name}: {:?} / 2000 extractions",
                    start.elapsed()
                );
            }
        }
    }
}

async fn setup_store(label: &str) -> (Db, String) {
    let store = Db::init_temp(&format!("fts_{label}_{}", crate::utils::random_string(6)))
        .await
        .unwrap();
    let (_agent, drive) = store.setup("Searcher").await.unwrap();
    (store, drive)
}

async fn note(store: &Db, parent: &str, name: &str) -> String {
    store
        .create_resource(urls::FOLDER, parent, name, None)
        .await
        .unwrap()
}

async fn note_with(store: &Db, parent: &str, name: &str, extra: Vec<(&str, Value)>) -> String {
    store
        .create_resource(urls::FOLDER, parent, name, Some(extra))
        .await
        .unwrap()
}

fn subjects(hits: &[super::SearchHit]) -> Vec<String> {
    hits.iter().map(|h| h.subject.to_string()).collect()
}

fn opts_parents(parent: &str) -> SearchOpts {
    SearchOpts {
        parents: Some(vec![parent.to_string()]),
        limit: Some(30),
        ..Default::default()
    }
}

#[tokio::test]
#[timeout(120000)]
async fn exact_title_match() {
    let (store, drive) = setup_store("exact").await;
    let id = note(&store, &drive, "AvocadoToastUnique").await;
    let hits = query(&store, "AvocadoToastUnique", &opts_parents(&drive)).unwrap();
    assert_eq!(subjects(&hits), vec![id]);
}

#[tokio::test]
#[timeout(120000)]
async fn prefix_typeahead() {
    let (store, drive) = setup_store("prefix").await;
    let id = note(&store, &drive, "AvocadoToastUnique").await;
    let hits = query(&store, "avo", &opts_parents(&drive)).unwrap();
    assert!(
        subjects(&hits).contains(&id),
        "prefix 'avo' should find AvocadoToastUnique, got {:?}",
        subjects(&hits)
    );
}

#[tokio::test]
#[timeout(120000)]
async fn one_edit_typo_finds_title() {
    let (store, drive) = setup_store("typo").await;
    let id = note(&store, &drive, "avocado").await;
    let hits = query(&store, "avacado", &opts_parents(&drive)).unwrap();
    assert!(
        subjects(&hits).contains(&id),
        "typo 'avacado' should find avocado, got {:?}",
        subjects(&hits)
    );
}

#[tokio::test]
#[timeout(120000)]
async fn title_ranks_above_description() {
    let (store, drive) = setup_store("rank").await;
    let in_title = note(&store, &drive, "xylophone").await;
    let in_desc = note_with(
        &store,
        &drive,
        "other-note",
        vec![(
            urls::DESCRIPTION,
            Value::Markdown("mentions xylophone in the body copy".into()),
        )],
    )
    .await;
    let hits = query(&store, "xylophone", &opts_parents(&drive)).unwrap();
    let ids = subjects(&hits);
    let title_pos = ids.iter().position(|s| s == &in_title);
    let desc_pos = ids.iter().position(|s| s == &in_desc);
    assert!(title_pos.is_some(), "title hit missing: {ids:?}");
    assert!(desc_pos.is_some(), "description hit missing: {ids:?}");
    assert!(
        title_pos.unwrap() < desc_pos.unwrap(),
        "title should rank above description: {ids:?}"
    );
}

#[tokio::test]
#[timeout(120000)]
async fn parent_scope_excludes_siblings() {
    let (store, drive) = setup_store("scope").await;
    let folder_a = note(&store, &drive, "FolderA").await;
    let folder_b = note(&store, &drive, "FolderB").await;
    let child_a = note(&store, &folder_a, "SharedNameXyz").await;
    let child_b = note(&store, &folder_b, "SharedNameXyz").await;

    let hits_a = query(&store, "SharedNameXyz", &opts_parents(&folder_a)).unwrap();
    let ids_a = subjects(&hits_a);
    assert!(
        ids_a.contains(&child_a),
        "folder A child missing: {ids_a:?}"
    );
    assert!(
        !ids_a.contains(&child_b),
        "folder B child leaked into folder A search: {ids_a:?}"
    );

    let hits_drive = query(&store, "SharedNameXyz", &opts_parents(&drive)).unwrap();
    let ids_drive = subjects(&hits_drive);
    assert!(ids_drive.contains(&child_a));
    assert!(ids_drive.contains(&child_b));
}

#[tokio::test]
#[timeout(120000)]
async fn several_parents_match_any_of_them() {
    let (store, drive) = setup_store("multi").await;
    let folder_a = note(&store, &drive, "FolderA").await;
    let folder_b = note(&store, &drive, "FolderB").await;
    let folder_c = note(&store, &drive, "FolderC").await;
    let child_a = note(&store, &folder_a, "MultiScopeTodo").await;
    let child_b = note(&store, &folder_b, "MultiScopeTodo").await;
    let child_c = note(&store, &folder_c, "MultiScopeTodo").await;

    let opts = SearchOpts {
        parents: Some(vec![folder_a.clone(), folder_b.clone()]),
        limit: Some(15),
        ..Default::default()
    };
    let ids = subjects(&query(&store, "MultiScopeTodo", &opts).unwrap());
    assert!(ids.contains(&child_a), "first parent missing: {ids:?}");
    assert!(ids.contains(&child_b), "second parent missing: {ids:?}");
    assert!(!ids.contains(&child_c), "unlisted parent leaked: {ids:?}");
}

#[tokio::test]
#[timeout(120000)]
async fn indexes_loro_document_body() {
    let (store, drive) = setup_store("body").await;
    let doc = crate::loro::AtomicLoroDoc::new();
    doc.doc()
        .get_text("documentContent")
        .insert(0, "xylophonebodytoken")
        .unwrap();
    doc.doc().commit();
    let snapshot = doc.export_snapshot();
    let reimported = crate::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap();
    let extracted = reimported.extract_document_plain_text();
    assert_eq!(
        extracted, "xylophonebodytoken",
        "snapshot should round-trip documentContent, got {extracted:?}"
    );

    let mut resource = Resource::new("did:ad:fts-body-doc".into());
    resource
        .set_unsafe(urls::NAME.into(), Value::String("PlainTitle".into()))
        .unwrap();
    resource
        .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive.clone().into()))
        .unwrap();
    resource
        .set_unsafe(
            urls::DRIVE_PROP.into(),
            Value::AtomicUrl(drive.clone().into()),
        )
        .unwrap();
    resource.insert_propval_raw(urls::LORO_UPDATE.into(), Value::LoroDoc(snapshot));
    store
        .add_resource_opts(&resource, false, false, false)
        .await
        .unwrap();
    let mut tx = crate::db::trees::Transaction::new();
    index_resource(&store, &resource, &mut tx).unwrap();
    store.apply_transaction(&mut tx).unwrap();

    let hits = query(&store, "xylophonebodytoken", &opts_parents(&drive)).unwrap();
    assert!(
        subjects(&hits).iter().any(|s| s.contains("fts-body-doc")),
        "body text should be searchable, got {:?}",
        subjects(&hits)
    );
}

#[tokio::test]
#[timeout(120000)]
async fn skips_commit_subjects() {
    let (store, drive) = setup_store("commit").await;
    let _id = note(&store, &drive, "CommitSkipUnique").await;
    let hits = query(&store, "CommitSkipUnique", &opts_parents(&drive)).unwrap();
    for hit in &hits {
        assert!(
            !hit.subject.is_commit_did(),
            "commit subject leaked into search: {}",
            hit.subject
        );
        assert!(
            !hit.subject.as_str().contains("/commits/"),
            "commit URL leaked into search: {}",
            hit.subject
        );
    }
    assert!(!hits.is_empty());
}

#[tokio::test]
#[timeout(120000)]
async fn update_replaces_old_title() {
    let (store, drive) = setup_store("update").await;
    let id = note(&store, &drive, "OldTitleUnique").await;
    let mut resource = store.get_resource(&id.as_str().into()).await.unwrap();
    resource
        .set_string(urls::NAME.into(), "NewTitleUnique", &store)
        .await
        .unwrap();
    resource.save_locally(&store).await.unwrap();

    let old = query(&store, "OldTitleUnique", &opts_parents(&drive)).unwrap();
    assert!(
        !subjects(&old).contains(&id),
        "old title should disappear after rename"
    );
    let new = query(&store, "NewTitleUnique", &opts_parents(&drive)).unwrap();
    assert!(subjects(&new).contains(&id), "new title should be indexed");
}

/// The text a client read from a file (`textContent`) finds the File, until
/// the text is replaced, and only for who may read it.
#[tokio::test]
#[timeout(120000)]
async fn a_file_is_found_by_its_text() {
    let (store, drive) = setup_store("file_text").await;
    let id = store
        .create_resource(
            urls::FILE,
            &drive,
            "Report",
            Some(vec![
                (urls::DOWNLOAD_URL, Value::String("/download/x".into())),
                (
                    urls::TEXT_CONTENT,
                    Value::String("first page\u{c}the heating network".into()),
                ),
            ]),
        )
        .await
        .unwrap();
    let find = |q: &str| subjects(&query(&store, q, &opts_parents(&drive)).unwrap());
    assert_eq!(find("report heating"), vec![id.clone()]);
    // A word at a page break is a word of its own.
    assert_eq!(find("page the"), vec![id.clone()]);

    let readable = |agent| store.resolve_search_hits(vec![id.clone()], agent, 10);
    assert_eq!(readable(crate::agents::ForAgent::Sudo).await.len(), 1);
    assert!(readable(crate::agents::ForAgent::Public).await.is_empty());

    let mut file = store.get_resource(&id.as_str().into()).await.unwrap();
    file.set(
        urls::TEXT_CONTENT.into(),
        Value::String("a cooling tower".into()),
        &store,
    )
    .await
    .unwrap();
    file.save_locally(&store).await.unwrap();
    assert!(find("heating").is_empty());
    assert_eq!(find("cooling"), vec![id]);
}

#[tokio::test]
#[timeout(120000)]
async fn delete_removes_from_index() {
    let (store, drive) = setup_store("delete").await;
    let id = note(&store, &drive, "DeleteMeUnique").await;
    assert!(!query(&store, "DeleteMeUnique", &opts_parents(&drive))
        .unwrap()
        .is_empty());
    store.remove_resource(&id.as_str().into()).await.unwrap();
    let hits = query(&store, "DeleteMeUnique", &opts_parents(&drive)).unwrap();
    assert!(
        !subjects(&hits).contains(&id),
        "deleted resource still searchable: {:?}",
        subjects(&hits)
    );
}

#[tokio::test]
#[timeout(120000)]
async fn unindex_is_idempotent() {
    let (store, drive) = setup_store("unindex").await;
    let id = note(&store, &drive, "IdempotentUnique").await;
    let mut tx = crate::db::trees::Transaction::new();
    unindex_subject(&store, &id, &mut tx).unwrap();
    store.apply_transaction(&mut tx).unwrap();
    let mut tx = crate::db::trees::Transaction::new();
    unindex_subject(&store, &id, &mut tx).unwrap();
    store.apply_transaction(&mut tx).unwrap();
    let hits = query(&store, "IdempotentUnique", &opts_parents(&drive)).unwrap();
    assert!(!subjects(&hits).contains(&id));
}

#[tokio::test]
#[timeout(120000)]
async fn empty_query_returns_nothing() {
    let (store, drive) = setup_store("empty").await;
    let _ = note(&store, &drive, "Something").await;
    let hits = query(&store, "   ", &opts_parents(&drive)).unwrap();
    assert!(hits.is_empty());
}

fn opts_filter(parent: &str, prop: &str, val: &str) -> SearchOpts {
    let mut filters = HashMap::new();
    filters.insert(prop.to_string(), val.to_string());
    SearchOpts {
        parents: Some(vec![parent.to_string()]),
        filters: Some(filters),
        limit: Some(30),
        ..Default::default()
    }
}

async fn add_classed(store: &Db, parent: &str, subject: &str, class: &str, name: &str) -> String {
    let mut resource = Resource::new(subject.into());
    resource
        .set_unsafe(urls::IS_A.into(), Value::ResourceArray(vec![class.into()]))
        .unwrap();
    resource
        .set_unsafe(urls::NAME.into(), Value::String(name.into()))
        .unwrap();
    resource
        .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(parent.into()))
        .unwrap();
    resource
        .set_unsafe(urls::DRIVE_PROP.into(), Value::AtomicUrl(parent.into()))
        .unwrap();
    if class == urls::FILE {
        resource
            .set_unsafe(
                urls::DOWNLOAD_URL.into(),
                Value::AtomicUrl("https://example.com/fts-file".into()),
            )
            .unwrap();
    }
    store.add_resource(&resource).await.unwrap();
    subject.to_string()
}

#[tokio::test]
#[timeout(120000)]
async fn empty_query_with_isa_filter() {
    let (store, drive) = setup_store("empty_isa").await;
    let folder = note(&store, &drive, "FilterOnlyFolder").await;
    let hits = query(&store, "", &opts_filter(&drive, urls::IS_A, urls::FOLDER)).unwrap();
    assert!(
        subjects(&hits).contains(&folder),
        "empty q + isA:Folder should find the folder, got {:?}",
        subjects(&hits)
    );
}

#[tokio::test]
#[timeout(120000)]
async fn text_and_isa_filter() {
    let (store, drive) = setup_store("text_isa").await;
    let folder = note(&store, &drive, "avocado").await;
    let file = add_classed(
        &store,
        &drive,
        "atomic:fts-avocado-file",
        urls::FILE,
        "avocado",
    )
    .await;
    let files = query(
        &store,
        "avocado",
        &opts_filter(&drive, urls::IS_A, urls::FILE),
    )
    .unwrap();
    let ids = subjects(&files);
    assert!(ids.contains(&file), "isA:File missed the file: {ids:?}");
    assert!(
        !ids.contains(&folder),
        "isA:File leaked the folder: {ids:?}"
    );

    let folders = query(
        &store,
        "avocado",
        &opts_filter(&drive, urls::IS_A, urls::FOLDER),
    )
    .unwrap();
    let folder_ids = subjects(&folders);
    assert!(
        folder_ids.contains(&folder),
        "isA:Folder missed the folder: {folder_ids:?}"
    );
    assert!(
        !folder_ids.contains(&file),
        "isA:Folder leaked the file: {folder_ids:?}"
    );
}

#[tokio::test]
#[timeout(120000)]
async fn filter_respects_parent_scope() {
    let (store, drive) = setup_store("filter_scope").await;
    let folder_a = note(&store, &drive, "FolderA").await;
    let folder_b = note(&store, &drive, "FolderB").await;
    let child_a = add_classed(
        &store,
        &folder_a,
        "did:ad:fts-file-a",
        urls::FILE,
        "ScopedFileA",
    )
    .await;
    let child_b = add_classed(
        &store,
        &folder_b,
        "did:ad:fts-file-b",
        urls::FILE,
        "ScopedFileB",
    )
    .await;

    let hits = query(&store, "", &opts_filter(&folder_a, urls::IS_A, urls::FILE)).unwrap();
    let ids = subjects(&hits);
    assert!(
        ids.contains(&crate::Subject::from(child_a.as_str()).pure_id()),
        "folder A file missing: {ids:?}"
    );
    assert!(
        !ids.contains(&crate::Subject::from(child_b.as_str()).pure_id()),
        "folder B file leaked into folder A: {ids:?}"
    );
}

#[test]
fn parse_search_filters_exact_pairs() {
    let isa = r#"https://atomicdata.dev/properties/isA:"https://atomicdata.dev/classes/File""#;
    let pairs = super::parse_search_filters(isa);
    assert_eq!(
        pairs,
        vec![(
            "https://atomicdata.dev/properties/isA".into(),
            "https://atomicdata.dev/classes/File".into()
        )]
    );

    let anded = r#"age:"10" AND name:"John""#;
    let mut parsed = super::parse_search_filters(anded);
    parsed.sort();
    assert_eq!(
        parsed,
        vec![("age".into(), "10".into()), ("name".into(), "John".into())]
    );
}

/// Direct index of a resource that never went through apply_commit, so the
/// test does not depend on FOLDER class validation.
#[tokio::test]
#[timeout(120000)]
async fn index_resource_roundtrip() {
    let (store, drive) = setup_store("roundtrip").await;
    let mut resource = Resource::new("did:ad:fts-roundtrip".into());
    resource
        .set_unsafe(urls::NAME.into(), Value::String("RoundtripName".into()))
        .unwrap();
    resource
        .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive.clone().into()))
        .unwrap();
    resource
        .set_unsafe(
            urls::DRIVE_PROP.into(),
            Value::AtomicUrl(drive.clone().into()),
        )
        .unwrap();
    store
        .add_resource_opts(&resource, false, false, false)
        .await
        .unwrap();
    let mut tx = crate::db::trees::Transaction::new();
    index_resource(&store, &resource, &mut tx).unwrap();
    store.apply_transaction(&mut tx).unwrap();
    let hits = query(&store, "RoundtripName", &opts_parents(&drive)).unwrap();
    assert_eq!(subjects(&hits), vec!["atomic:fts-roundtrip".to_string()]);
}

fn plain(store: &Db, drive: &str, subject: &str, name: &str, description: &str) -> Resource {
    let _ = store;
    let mut resource = Resource::new(subject.into());
    resource
        .set_unsafe(urls::NAME.into(), Value::String(name.into()))
        .unwrap();
    resource
        .set_unsafe(urls::DESCRIPTION.into(), Value::String(description.into()))
        .unwrap();
    resource
        .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive.into()))
        .unwrap();
    resource
        .set_unsafe(urls::DRIVE_PROP.into(), Value::AtomicUrl(drive.into()))
        .unwrap();
    resource
}

/// [`plain`], but below `parent` instead of directly in the drive.
fn nested(store: &Db, drive: &str, parent: &str, subject: &str, name: &str) -> Resource {
    let mut resource = plain(store, drive, subject, name, "");
    resource
        .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(parent.into()))
        .unwrap();
    resource
}

async fn apply_index(store: &Db, resource: &Resource) -> crate::db::trees::Transaction {
    // The row too: a search entry whose resource is gone is not listed.
    // Editing an indexed resource again finds its row already there.
    let _ = store.add_resource_opts(resource, false, false, false).await;
    let mut tx = crate::db::trees::Transaction::new();
    index_resource(store, resource, &mut tx).unwrap();
    let ops = tx.clone();
    store.apply_transaction(&mut tx).unwrap();
    ops
}

fn count_ops(tx: &crate::db::trees::Transaction, tree: crate::db::trees::Tree) -> usize {
    tx.iter().filter(|op| op.tree == tree).count()
}

/// Unscoped roots have no ancestors to walk. A folder without any text,
/// however, has no search row and still needs the resource fallback.
#[tokio::test]
async fn scoped_prefix_skips_unrelated_roots_but_walks_unindexed_parents() {
    let (store, drive) = setup_store("scoped_roots").await;
    for i in 0..20 {
        let mut root = Resource::new(format!("atomic:root-{i}"));
        root.set_unsafe(urls::NAME.into(), Value::String("Zyzzyva".into()))
            .unwrap();
        apply_index(&store, &root).await;
    }
    let mut folder = Resource::new("atomic:no-text".into());
    folder
        .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive.clone().into()))
        .unwrap();
    apply_index(&store, &folder).await;
    for i in 0..3 {
        let mut child = Resource::new(format!("atomic:child-{i}"));
        child
            .set_unsafe(urls::NAME.into(), Value::String("Zyzzyva".into()))
            .unwrap();
        child
            .set_unsafe(
                urls::PARENT.into(),
                Value::AtomicUrl(folder.get_subject().clone()),
            )
            .unwrap();
        apply_index(&store, &child).await;
    }
    store.reset_fetch_counters();
    let hits = query(&store, "zy", &opts_parents(&drive)).unwrap();
    assert_eq!(hits.len(), 3);
    assert!(hits
        .iter()
        .all(|hit| hit.subject.as_str().starts_with("atomic:child-")));
    assert!(store.get_resource_shallow_call_count() <= 2);
}

/// Compare against exhaustive matching, including the full posting lists
/// (BM25 needs each term's TFs and global DF exactly once).
#[tokio::test]
#[timeout(120000)]
async fn prefix_scans_match_exhaustive_postings() {
    use super::{
        decode_tf, for_each_posting_list, min_prefix_levenshtein, one_edits, posting_from_key,
        Field,
    };
    use crate::db::trees::Tree;

    let (store, drive) = setup_store("prefix_scans").await;
    for (id, name, description) in [
        ("one", "Avocado avocado avow café", "Avocado abcdefghijklm"),
        ("two", "Avocado abcdefghijklmno", "Avow avo abcxefghijklm"),
        ("three", "Avacado avo caféine", "Avocado avocado"),
        (
            "four",
            "Winteravocadotaart xabcdefghijklmno",
            "winteravocado",
        ),
    ] {
        let r = plain(
            &store,
            &drive,
            &format!("atomic:fts-{id}"),
            name,
            description,
        );
        apply_index(&store, &r).await;
    }

    for q in [
        "a",
        "av",
        "avo",
        "avocado",
        "avcado",
        "avocdao",
        "café",
        "abcdefghijkl",
        "abcdefghijklm",
        "zzzzzz",
    ] {
        let len = q.chars().count();
        let fields: &[Field] = if len < 3 {
            &[Field::Title]
        } else {
            &Field::ALL
        };
        let edits = if (3..=12).contains(&len) {
            one_edits(q)
        } else {
            Default::default()
        };
        let mut expected = HashMap::new();
        for pair in store.kv.iter_tree(Tree::SearchPostings) {
            let (key, val) = pair.unwrap();
            let field = Field::from_u8(key[0]).unwrap();
            let (term, id) = posting_from_key(&key, field).unwrap();
            if fields.contains(&field)
                && (term.starts_with(q)
                    || edits.iter().any(|e| term.starts_with(e.as_str()))
                    || (len > 12 && min_prefix_levenshtein(q, term) <= 1)
                    || (len >= 5 && term.chars().count() >= 12 && term.contains(q)))
            {
                expected
                    .entry((field, term.to_owned()))
                    .or_insert_with(Vec::new)
                    .push((id, decode_tf(&val)));
            }
        }

        let mut actual = HashMap::new();
        for_each_posting_list(&store, q, fields, |field, term, postings| {
            let duplicate = actual.insert((field, term.to_owned()), postings.to_vec());
            assert!(duplicate.is_none(), "scored {field:?} {term} twice for {q}");
            Ok(())
        })
        .unwrap();
        assert_eq!(actual, expected, "query {q}");
    }
}

/// A document of one title and one description word keeps its postings small:
/// the key ends in an 8-byte id, not the subject, and the term frequency takes
/// one byte.
#[tokio::test]
#[timeout(120000)]
async fn postings_are_keyed_by_a_short_document_id() {
    use crate::db::trees::Tree;
    let (store, drive) = setup_store("shortkeys").await;
    let r = plain(&store, &drive, "did:ad:fts-short", "Zebrafish", "grazing");
    apply_index(&store, &r).await;

    // The store already holds the bootstrap resources; look at ours only.
    let mut seen = 0;
    for pair in store.kv.iter_tree(Tree::SearchPostings) {
        let (key, val) = pair.unwrap();
        let token = super::keys::posting_from_key(&key, super::keys::Field::Title)
            .or_else(|| super::keys::posting_from_key(&key, super::keys::Field::Description))
            .map(|(term, _)| term);
        if matches!(token, Some("zebrafish" | "grazing")) {
            // field (1) + token + 0x00 + 8-byte id
            assert_eq!(key.len(), 1 + token.unwrap().len() + 1 + 8);
            assert_eq!(val.len(), 1);
            seen += 1;
        }
    }
    assert_eq!(seen, 2);
}

/// Re-indexing an unchanged resource writes its document row and nothing
/// else; an edit writes only the postings that changed.
#[tokio::test]
#[timeout(120000)]
async fn reindex_writes_only_changed_postings() {
    use crate::db::trees::Tree;
    let (store, drive) = setup_store("diff").await;
    let before = plain(&store, &drive, "did:ad:fts-diff", "Quartz", "river stones");
    let first = apply_index(&store, &before).await;
    assert_eq!(count_ops(&first, Tree::SearchPostings), 3);

    let again = apply_index(&store, &before).await;
    assert_eq!(count_ops(&again, Tree::SearchPostings), 0);
    assert_eq!(count_ops(&again, Tree::SearchDocs), 1);

    let after = plain(&store, &drive, "did:ad:fts-diff", "Quartz", "river pebbles");
    let edit = apply_index(&store, &after).await;
    // One posting removed ("stones"), one added ("pebbles").
    assert_eq!(count_ops(&edit, Tree::SearchPostings), 2);

    let opts = opts_parents(&drive);
    assert!(subjects(&query(&store, "stones", &opts).unwrap()).is_empty());
    assert_eq!(
        subjects(&query(&store, "pebbles", &opts).unwrap()),
        vec!["atomic:fts-diff".to_string()]
    );
    assert_eq!(
        subjects(&query(&store, "quartz", &opts).unwrap()),
        vec!["atomic:fts-diff".to_string()]
    );
}

/// Trigram rows exist only for terms a one-edit lookup can reach (12+
/// characters), and a typo in such a term is still found through them.
#[tokio::test]
#[timeout(120000)]
async fn trigrams_cover_long_terms_only() {
    use crate::db::trees::Tree;
    let (store, drive) = setup_store("trigrams").await;
    let short = plain(&store, &drive, "did:ad:fts-tri-short", "avocado", "toast");
    let first = apply_index(&store, &short).await;
    assert_eq!(count_ops(&first, Tree::SearchTrigrams), 0);

    let long = plain(
        &store,
        &drive,
        "did:ad:fts-tri-long",
        "internationalization",
        "",
    );
    apply_index(&store, &long).await;
    assert!(store.kv.len(Tree::SearchTrigrams).unwrap() > 0);

    let hits = query(&store, "internationalizaton", &opts_parents(&drive)).unwrap();
    assert_eq!(subjects(&hits), vec!["atomic:fts-tri-long".to_string()]);
}

/// A part of a compound finds the whole word, after the word itself, and a
/// quoted or left-out word still means only that word.
#[tokio::test]
#[timeout(120000)]
async fn a_part_of_a_compound_finds_it() {
    let (store, drive) = setup_store("compound").await;
    for (id, name, description) in [
        ("long", "Meerjarenbegroting", ""),
        ("exact", "Begroting", ""),
        ("body", "Notitie", "Over de programmabegrotingen"),
        ("other", "Jaarverslag", ""),
    ] {
        let r = plain(&store, &drive, &format!("atomic:{id}"), name, description);
        apply_index(&store, &r).await;
    }
    let find = |q: &str| subjects(&query(&store, q, &opts_parents(&drive)).unwrap());
    assert_eq!(
        find("begroting"),
        ["atomic:exact", "atomic:long", "atomic:body"]
    );
    assert_eq!(find("\"begroting\""), ["atomic:exact"]);
    assert_eq!(find("begroting -begroting"), ["atomic:long", "atomic:body"]);
    // Too short to look for inside other words.
    assert!(find("groo").is_empty());
}

/// Removing a resource's text drops every posting and the document row.
#[tokio::test]
#[timeout(120000)]
async fn emptied_resource_leaves_no_postings() {
    use crate::db::trees::Tree;
    let (store, drive) = setup_store("emptied").await;
    let r = plain(&store, &drive, "did:ad:fts-empty", "Marmot", "burrow");
    let postings_before = store.kv.len(Tree::SearchPostings).unwrap();
    let docs_before = store.kv.len(Tree::SearchDocs).unwrap();
    apply_index(&store, &r).await;
    assert_eq!(
        store.kv.len(Tree::SearchPostings).unwrap(),
        postings_before + 2
    );

    let blank = plain(&store, &drive, "did:ad:fts-empty", "", "");
    apply_index(&store, &blank).await;
    assert_eq!(store.kv.len(Tree::SearchPostings).unwrap(), postings_before);
    assert_eq!(store.kv.len(Tree::SearchDocs).unwrap(), docs_before);
}

#[tokio::test]
#[timeout(120000)]
async fn destroy_commit_removes_parent_and_children_from_index() {
    let (store, drive) = setup_store("destroy_cascade").await;
    let parent = note(&store, &drive, "CascadeParentUnique").await;
    let child = note(&store, &parent, "CascadeChildUnique").await;
    let grandchild = note(&store, &child, "CascadeGrandchildUnique").await;

    let mut resource = store.get_resource(&parent.as_str().into()).await.unwrap();
    resource.destroy(&store).await.unwrap();

    for (q, id) in [
        ("CascadeParentUnique", &parent),
        ("CascadeChildUnique", &child),
        ("CascadeGrandchildUnique", &grandchild),
    ] {
        let hits = query(&store, q, &opts_parents(&drive)).unwrap();
        assert!(
            !subjects(&hits).contains(id),
            "destroyed {q} still searchable: {:?}",
            subjects(&hits)
        );
    }
}

#[tokio::test]
#[timeout(120000)]
async fn entry_without_a_resource_is_not_listed() {
    let (store, drive) = setup_store("orphan").await;
    let id = note(&store, &drive, "OrphanEntryUnique").await;
    assert!(
        subjects(&query(&store, "OrphanEntryUnique", &opts_parents(&drive)).unwrap()).contains(&id)
    );

    // Drop only the resource row, as an interrupted write would leave it.
    let mut tx = crate::db::trees::Transaction::new();
    tx.push(crate::db::trees::Operation::remove_resource(
        &crate::identifiers::canonicalize_scheme(&id),
    ));
    store.apply_transaction(&mut tx).unwrap();

    let hits = query(&store, "OrphanEntryUnique", &opts_parents(&drive)).unwrap();
    assert!(
        !subjects(&hits).contains(&id),
        "entry without a resource still listed: {:?}",
        subjects(&hits)
    );
}

/// A project directly in the drive comes before what is named after it deeper
/// down, also when only the project has a long description.
#[tokio::test]
#[timeout(120000)]
async fn top_of_the_hierarchy_ranks_above_its_children() {
    let (store, drive) = setup_store("depth").await;
    let description = "Lessons, exercises and progress for schools, in one place. \
        Teachers put a course together from skills, follow how far every student \
        is and see at a glance who needs help. Students practise at their own \
        pace, on a phone or a computer, and pick up where they left off. The \
        driving theory course is the first one that is complete; physics and \
        piano follow. Everything is stored in your own drive, so a school \
        decides who may read it and can take it along. This page collects the \
        plan, the open questions, the notes of the talks with teachers and the \
        links to the designs. Start with the roadmap when you are new here.";
    for r in [
        plain(
            &store,
            &drive,
            "atomic:project",
            "Atomic Education",
            description,
        ),
        plain(&store, &drive, "atomic:identities", "App identities", ""),
        nested(
            &store,
            &drive,
            "atomic:identities",
            "atomic:agent",
            "Atomic Education (app)",
        ),
        nested(
            &store,
            &drive,
            "atomic:project",
            "atomic:schema",
            "Atomic Education schema",
        ),
        nested(
            &store,
            &drive,
            "atomic:project",
            "atomic:view",
            "Atomic Education view",
        ),
    ] {
        apply_index(&store, &r).await;
    }
    let hits = subjects(&query(&store, "atomic educ", &opts_parents(&drive)).unwrap());
    assert_eq!(hits.len(), 4, "{hits:?}");
    assert_eq!(hits[0], "atomic:project", "{hits:?}");
}

/// Depth only decides between similar matches.
#[tokio::test]
#[timeout(120000)]
async fn depth_orders_equal_titles_but_not_better_ones() {
    let (store, drive) = setup_store("depth_exact").await;
    let mut parent = drive.clone();
    for level in 0..5 {
        let folder = format!("atomic:level-{level}");
        apply_index(&store, &nested(&store, &drive, &parent, &folder, "Map")).await;
        parent = folder;
    }
    for r in [
        nested(&store, &drive, &parent, "atomic:a-deep", "Zebra"),
        nested(
            &store,
            &drive,
            "atomic:level-0",
            "atomic:b-second",
            "Zebras",
        ),
        nested(&store, &drive, &drive, "atomic:c-top", "Zebras"),
    ] {
        apply_index(&store, &r).await;
    }
    let hits = query(&store, "zebra", &opts_parents(&drive)).unwrap();
    assert_eq!(
        subjects(&hits),
        ["atomic:a-deep", "atomic:c-top", "atomic:b-second"]
    );
}

/// Without a complete chain to the drive there is no telling how deep a
/// document is, so it is found but not moved up.
#[tokio::test]
#[timeout(120000)]
async fn unknown_depth_is_not_boosted() {
    let (store, drive) = setup_store("depth_unknown").await;
    for r in [
        nested(&store, &drive, "atomic:not-here", "atomic:lost", "Walrus"),
        nested(&store, &drive, "atomic:lost", "atomic:below-lost", "Walrus"),
        nested(&store, &drive, "atomic:loop-b", "atomic:loop-a", "Walrus"),
        nested(&store, &drive, "atomic:loop-a", "atomic:loop-b", "Walrus"),
        nested(&store, &drive, "atomic:self", "atomic:self", "Walrus"),
        nested(
            &store,
            &drive,
            "atomic:loop-a",
            "atomic:below-loop",
            "Walrus",
        ),
        nested(&store, &drive, &drive, "atomic:top", "Walrus"),
        nested(&store, &drive, "atomic:top", "atomic:under-top", "Walrus"),
    ] {
        apply_index(&store, &r).await;
    }
    let hits = query(&store, "walrus", &opts_parents(&drive)).unwrap();
    assert_eq!(hits.len(), 8, "{hits:?}");
    assert_eq!(
        subjects(&hits)[..2],
        ["atomic:top", "atomic:under-top"],
        "{hits:?}"
    );
    let unboosted = hits[2].score;
    assert!(hits[2..].iter().all(|h| h.score == unboosted), "{hits:?}");
    assert!((hits[0].score / unboosted - 1.5).abs() < 0.001, "{hits:?}");
    assert!((hits[1].score / unboosted - 1.25).abs() < 0.001, "{hits:?}");
}

/// Timing probe for short queries on a big multi-drive store. Items sit in
/// each other, ten to a folder, so most of 10000 are four levels deep. Run with
/// `BENCH_DOCS=10000 cargo test -p atomic_lib --features db-redb --lib --release -- --ignored --nocapture bench_short_query`.
#[tokio::test]
#[ignore]
async fn bench_short_query_scoped_to_one_drive() {
    let (store, _drive) = setup_store("bench").await;
    let drives: Vec<String> = (0..4).map(|i| format!("atomic:bench-drive-{i}")).collect();
    let per_drive: usize = std::env::var("BENCH_DOCS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(10_000);
    let words = [
        "budget", "board", "brief", "build", "backlog", "bravo", "beta", "notes", "plan", "report",
        "meeting", "design", "alpha", "review", "tasks",
    ];
    let mut resources = Vec::new();
    for (d, drv) in drives.iter().enumerate() {
        let mut root = Resource::new(drv.as_str().into());
        root.set_unsafe(urls::NAME.into(), Value::String(format!("Workspace {d}")))
            .unwrap();
        let _ = store.add_resource_opts(&root, false, false, false).await;
        resources.push(root);
        for i in 0..per_drive {
            let name = format!(
                "{} {} {}",
                words[(i * 7 + d) % words.len()],
                words[(i * 3 + 1) % words.len()],
                i
            );
            let desc = format!("{} item {}", words[(i + d) % words.len()], i);
            let subject = format!("atomic:bench-{d}-{i}");
            let mut r = plain(&store, drv, &subject, &name, &desc);
            if i >= 10 {
                let folder = format!("atomic:bench-{d}-{}", i / 10 - 1);
                r.set_unsafe(urls::PARENT.into(), Value::AtomicUrl(folder.into()))
                    .unwrap();
            }
            let _ = store.add_resource_opts(&r, false, false, false).await;
            resources.push(r);
        }
    }
    let t = std::time::Instant::now();
    super::index_resources(&store, &resources, 500).unwrap();
    println!("indexed {} docs in {:?}", resources.len(), t.elapsed());

    for (label, q) in [
        ("1-char", "b"),
        ("3-char", "bud"),
        ("full", "budget"),
        ("in long words", "ation"),
        ("two words", "budget item"),
        ("quoted", "\"budget item\""),
        ("quoted, rare", "\"item budget\""),
        ("left out", "budget -item"),
        ("either", "budget OR board"),
    ] {
        let opts = SearchOpts {
            parents: Some(vec![drives[0].clone()]),
            limit: Some(30),
            ..Default::default()
        };
        let _ = query(&store, q, &opts).unwrap();
        let t = std::time::Instant::now();
        let mut n = 0;
        for _ in 0..3 {
            n = query(&store, q, &opts).unwrap().len();
        }
        println!("BENCH q={q:?} ({label}) hits={n} avg={:?}", t.elapsed() / 3);
        let (_, timings) = super::query_timed(&store, q, &opts).unwrap();
        println!("  {timings:?}");
    }
}

/// Timing probe for words in a row, which are checked in the stored text: two
/// drives of documents whose bodies are only in their Loro snapshots. Run with
/// `BENCH_DOCS=2000 cargo test -p atomic_lib --features db-redb --lib --release -- --ignored --nocapture bench_words_in_a_row`.
#[tokio::test]
#[ignore]
async fn bench_words_in_a_row_in_document_bodies() {
    let (store, _drive) = setup_store("bench_bodies").await;
    let drives = ["atomic:bench-bodies-0", "atomic:bench-bodies-1"];
    let per_drive: usize = std::env::var("BENCH_DOCS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(2_000);
    let (mut n_words, mut n_bytes) = (0, 0);
    for (d, drive) in drives.iter().enumerate() {
        for i in 0..per_drive {
            let doc = crate::loro::AtomicLoroDoc::new();
            for (property, value) in [
                (urls::NAME, Value::String(format!("Item {i}"))),
                (
                    urls::IS_A,
                    Value::ResourceArray(vec![urls::DOCUMENT_V2.into()]),
                ),
                (urls::PARENT, Value::AtomicUrl((*drive).into())),
                (urls::DRIVE_PROP, Value::AtomicUrl((*drive).into())),
            ] {
                doc.set_property(property, &value).unwrap();
            }
            let pm = doc.doc().get_map("doc");
            pm.insert("nodeName", "doc").unwrap();
            let blocks = pm
                .insert_container("children", loro::LoroList::new())
                .unwrap();
            // 5 to 50 paragraphs of 60 words.
            let paragraphs = 5 + (i * 7) % 46;
            for p in 0..paragraphs {
                let mut text: Vec<String> = (0..60)
                    .map(|w| format!("word{}", (i * 31 + p * 97 + w * w * 13) % 3000))
                    .collect();
                if p == paragraphs / 2 {
                    text[10] = "network of heating".into();
                    text[20] = "annual review".into();
                    if i % 100 == 0 {
                        text[30] = "version is old".into();
                    }
                }
                n_words += text.len();
                let block = blocks.insert_container(p, loro::LoroMap::new()).unwrap();
                block.insert("nodeName", "paragraph").unwrap();
                block
                    .insert_container("children", loro::LoroList::new())
                    .unwrap()
                    .insert_container(0, loro::LoroText::new())
                    .unwrap()
                    .insert(0, &text.join(" "))
                    .unwrap();
            }
            doc.commit();
            let snapshot = doc.export_snapshot();
            n_bytes += snapshot.len();
            crate::sync::ws_apply::apply_state_update(
                &store,
                &format!("atomic:bench-body-{d}-{i}"),
                &snapshot,
            )
            .await
            .unwrap();
        }
    }
    let n_docs = drives.len() * per_drive;
    println!(
        "{n_docs} documents, on average {} words and a snapshot of {} bytes",
        n_words / n_docs,
        n_bytes / n_docs
    );
    let row = store
        .get_resource_shallow(&"atomic:bench-body-0-0".into())
        .unwrap();
    assert_eq!(body_text(&row), "", "the body must not be in the row");

    // `annual review` is in a row in every body and nowhere else, so its rows
    // only come out right when the bodies are decoded.
    let filter = Some((urls::IS_A, urls::DOCUMENT_V2));
    for (label, q, filter, n_parents, expected) in [
        ("no quotes", "heating network", None, 1, 30),
        ("in a row everywhere", "\"annual review\"", None, 1, 30),
        ("in a row nowhere", "\"heating network\"", None, 1, 0),
        ("left out, rare", "heating -\"old version\"", None, 1, 30),
        ("left out, all", "heating -\"annual review\"", None, 1, 0),
        ("list", "-\"heating network\"", filter, 1, 30),
        ("list, rare", "-\"old version\"", filter, 1, 30),
        ("list, all", "-\"annual review\"", filter, 1, 0),
        ("list, 2 parents", "-\"heating network\"", filter, 2, 30),
    ] {
        let opts = SearchOpts {
            parents: Some(drives[..n_parents].iter().map(|d| d.to_string()).collect()),
            filter_pairs: filter.map(|(p, v)| vec![(p.to_string(), v.to_string())]),
            limit: Some(30),
            ..Default::default()
        };
        assert_eq!(query(&store, q, &opts).unwrap().len(), expected, "{label}");
        store.reset_fetch_counters();
        let t = std::time::Instant::now();
        for _ in 0..3 {
            query(&store, q, &opts).unwrap();
        }
        println!(
            "BENCH q={q:?} ({label}) hits={expected} rows read={} avg={:?}",
            store.get_resource_shallow_call_count() / 3,
            t.elapsed() / 3
        );
    }
}

#[tokio::test]
#[timeout(120000)]
async fn trashed_items_are_hidden_unless_included_or_searched_inside_the_trash() {
    let (store, drive) = setup_store("trash").await;
    let keep = note(&store, &drive, "Zucchini kept").await;
    let gone = note(&store, &drive, "Zucchini gone").await;
    let outer = note(&store, &drive, "Zucchini outer").await;
    let inner = note(&store, &outer, "Zucchini inner").await;
    crate::trash::trash(&store, &gone, &drive).await.unwrap();
    crate::trash::trash(&store, &outer, &drive).await.unwrap();
    let trash_folder = crate::trash::peek_trash_folder(&store, &drive).unwrap();

    // Default: only what is outside the trash. The trash folder is named
    // "Trash", so it does not match this query either way.
    let hits = subjects(&query(&store, "zucchini", &opts_parents(&drive)).unwrap());
    assert_eq!(hits, vec![keep.clone()]);

    // Opted in: everything, including items under a trashed folder.
    let mut with_trashed = opts_parents(&drive);
    with_trashed.include_trashed = true;
    let hits = subjects(&query(&store, "zucchini", &with_trashed).unwrap());
    for subject in [&keep, &gone, &outer, &inner] {
        assert!(hits.contains(subject), "{subject} missing from {hits:?}");
    }

    // Searching within the trash is the Trash view: nothing is hidden.
    let hits = subjects(&query(&store, "zucchini", &opts_parents(&trash_folder)).unwrap());
    assert!(
        hits.contains(&gone) && hits.contains(&outer) && hits.contains(&inner),
        "{hits:?}"
    );
    assert!(!hits.contains(&keep));

    // Same for a search scoped to something inside the trash.
    let hits = subjects(&query(&store, "zucchini", &opts_parents(&outer)).unwrap());
    assert!(hits.contains(&inner), "{hits:?}");

    // Restoring brings it back.
    crate::trash::restore(&store, &gone, &drive).await.unwrap();
    let hits = subjects(&query(&store, "zucchini", &opts_parents(&drive)).unwrap());
    assert!(hits.contains(&gone) && hits.contains(&keep), "{hits:?}");
    assert!(!hits.contains(&outer) && !hits.contains(&inner), "{hits:?}");
}

#[tokio::test]
#[timeout(120000)]
async fn trashed_items_are_hidden_from_filter_only_search_too() {
    let (store, drive) = setup_store("trash_filter").await;
    let keep = note(&store, &drive, "Kept").await;
    let gone = note(&store, &drive, "Gone").await;
    crate::trash::trash(&store, &gone, &drive).await.unwrap();

    let opts = opts_filter(&drive, urls::IS_A, urls::FOLDER);
    let hits = subjects(&query(&store, "", &opts).unwrap());
    assert!(hits.contains(&keep) && !hits.contains(&gone), "{hits:?}");

    let mut opts = opts_filter(&drive, urls::IS_A, urls::FOLDER);
    opts.include_trashed = true;
    let hits = subjects(&query(&store, "", &opts).unwrap());
    assert!(hits.contains(&keep) && hits.contains(&gone), "{hits:?}");
}

#[tokio::test]
#[timeout(120000)]
async fn built_in_classes_are_found_when_scoped_to_drive_and_atomicdata_dev() {
    // The class picker searches `[drive, "https://atomicdata.dev"]`; the base
    // classes (Agent, Drive, ...) must show up there.
    let (store, drive) = setup_store("builtin_classes").await;
    let opts = SearchOpts {
        parents: Some(vec![drive, "https://atomicdata.dev".to_string()]),
        filters: Some(HashMap::from([(
            urls::IS_A.to_string(),
            urls::CLASS.to_string(),
        )])),
        limit: Some(30),
        ..Default::default()
    };
    let hits = query(&store, "agent", &opts).unwrap();
    assert!(
        subjects(&hits).contains(&urls::AGENT.to_string()),
        "Agent class missing from {:?}",
        subjects(&hits)
    );
}

/// A store whose rows arrived through a migration (sled → redb) has no search
/// index. `maybe_rebuild_search_index` only rebuilt when the index was empty,
/// and ran after `bootstrap` and the message migrations, which index what they
/// add; so the index was never empty there and never rebuilt, and search on a
/// migrated store found nothing but the defaults.
///
/// Also covers a store that already went through that once (marked ready, a
/// few entries): the snapshot backfill flags it for one rebuild.
#[tokio::test]
#[timeout(120000)]
async fn a_migrated_store_gets_its_search_index_built_on_open() {
    use crate::db::trees::Tree;

    let dir = ".temp/db/search_rebuild_after_migration";
    let uploads = format!("{dir}/uploads");
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(&uploads).unwrap();
    let open = || {
        Db::init_redb_file(
            std::path::Path::new(dir),
            Some("https://localhost".into()),
            std::path::Path::new(&uploads),
        )
    };
    let subject = crate::Subject::from_raw(
        "https://localhost/migrated-searchable",
        Some("https://localhost"),
    );
    let hits = |store: &Db| {
        query(store, "QuetzalMigratedUnique", &SearchOpts::default())
            .unwrap()
            .len()
    };

    // Leave the store as `migrate_from_sled` would: rows only, no snapshot,
    // no search index, and no marker of either; the defaults must be
    // seeded again, as on a store that never saw this build.
    let forget_everything_but_the_rows = |store: &Db, keep_search_marker: bool| {
        for tree in super::keys::search_trees() {
            store.kv.clear_tree(tree).unwrap();
        }
        let mut meta: Vec<&[u8]> = vec![
            b"defaults_fingerprint",
            crate::db::snapshot_backfill::SNAPSHOT_BACKFILL_KEY,
        ];
        if !keep_search_marker {
            meta.push(super::keys::SEARCH_INDEX_VERSION_KEY);
        }
        for key in meta {
            store.kv.remove(Tree::PluginMeta, key).unwrap();
        }
        store
            .kv
            .remove(Tree::LoroSnapshots, subject.pure_id().as_bytes())
            .unwrap();
        store.kv.flush().unwrap();
    };

    {
        let store = open().await.unwrap();
        let mut resource = Resource::new(subject.to_string());
        resource
            .set_unsafe(
                urls::NAME.into(),
                Value::String("QuetzalMigratedUnique".into()),
            )
            .unwrap();
        store.add_resource(&resource).await.unwrap();
        assert_eq!(hits(&store), 1, "precondition: indexed on write");
        forget_everything_but_the_rows(&store, false);
        assert_eq!(hits(&store), 0);
    }

    let reopened = open().await.unwrap();
    assert_eq!(
        hits(&reopened),
        1,
        "a migrated store must be indexed on open, though bootstrap adds entries"
    );

    // A store that went through the old open already: marked ready, and
    // holding only what bootstrap indexed.
    forget_everything_but_the_rows(&reopened, true);
    drop(reopened);
    let reopened = open().await.unwrap();
    assert_eq!(
        hits(&reopened),
        1,
        "the backfill must flag a store it filled for one search rebuild"
    );
    assert!(reopened
        .kv
        .get(
            Tree::PluginMeta,
            crate::db::snapshot_backfill::SEARCH_REBUILD_PENDING_KEY
        )
        .unwrap()
        .is_none());
}

/// An ontology made from JSON Schema (`ensure_ontology`, the MCP tool) gives
/// `name` its own content-addressed Property, not the core `name`. A person
/// or project named through it must still be found by its name: the bench's
/// "Bram de Wit" was not indexed at all.
#[tokio::test]
#[timeout(120000)]
async fn ontology_name_and_description_properties_are_indexed() {
    let (store, drive) = setup_store("ontology_name").await;
    let ontology = "atomic:ontology-studio";
    let prop = |shortname: &str| {
        let id = crate::property_identity::property_id(ontology, shortname, urls::STRING).unwrap();
        let mut p = Resource::new(id.clone());
        p.set_unsafe(urls::SHORTNAME.into(), Value::Slug(shortname.into()))
            .unwrap();
        p.set_unsafe(
            urls::DATATYPE_PROP.into(),
            Value::AtomicUrl(urls::STRING.into()),
        )
        .unwrap();
        p.set_unsafe(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::PROPERTY.into()]),
        )
        .unwrap();
        (id, p)
    };
    let (name_prop, name_res) = prop("name");
    let (description_prop, description_res) = prop("description");
    let (email_prop, email_res) = prop("email");
    for p in [&name_res, &description_res, &email_res] {
        store
            .add_resource_opts(p, false, false, false)
            .await
            .unwrap();
    }

    let mut person = Resource::new("atomic:fts-person-bram".into());
    for (p, v) in [
        (&name_prop, "Bram de Wit"),
        (&description_prop, "Designer, likes typefaces"),
        (&email_prop, "bram@example.com"),
    ] {
        person
            .set_unsafe(p.clone(), Value::String(v.into()))
            .unwrap();
    }
    person
        .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive.clone().into()))
        .unwrap();
    person
        .set_unsafe(
            urls::DRIVE_PROP.into(),
            Value::AtomicUrl(drive.clone().into()),
        )
        .unwrap();
    apply_index(&store, &person).await;

    let want = vec!["atomic:fts-person-bram".to_string()];
    for q in ["Bram", "Wit", "Bram de Wit", "bram de wit"] {
        let hits = query(&store, q, &opts_parents(&drive)).unwrap();
        assert_eq!(subjects(&hits), want, "query {q:?}");
    }
    // The ontology's description is the description field.
    let hits = query(&store, "typefaces", &opts_parents(&drive)).unwrap();
    assert_eq!(subjects(&hits), want);
    // Other properties are not text fields: an email is not searchable.
    assert!(query(&store, "example", &opts_parents(&drive))
        .unwrap()
        .is_empty());
}

/// The class picker of a Relation column searches `isA:Class` under
/// `[drive, other drives…, "https://atomicdata.dev"]`. A table's row class
/// ("Medewerker") sits in an ontology next to the row classes of the other
/// tables. With nothing typed the hits must follow that order, so the user's
/// own classes come first; they used to be sorted by subject only, which put
/// the first parents' classes wherever their (random) DIDs happened to sort.
#[tokio::test]
#[timeout(120000)]
async fn class_picker_finds_row_classes_and_lists_them_in_parent_order() {
    let (store, drive) = setup_store("row_class").await;
    let ontology = note(&store, &drive, "Ontologie").await;
    let other = note(&store, &drive, "Andere drive").await;
    let class = |subject: &str, parent: &str, name: &str| {
        let mut r = Resource::new(subject.into());
        for (p, v) in [
            (urls::IS_A, Value::ResourceArray(vec![urls::CLASS.into()])),
            (urls::NAME, Value::String(name.into())),
            (urls::SHORTNAME, Value::Slug(name.to_lowercase())),
            (
                urls::DESCRIPTION,
                Value::String(format!("Represents a row in the {name}s table")),
            ),
            (urls::PARENT, Value::AtomicUrl(parent.into())),
            (urls::DRIVE_PROP, Value::AtomicUrl(drive.as_str().into())),
        ] {
            r.set_unsafe(p.into(), v).unwrap();
        }
        r
    };
    for i in 0..40 {
        let subject = format!("did:ad:row-class-{i:02}");
        store
            .add_resource(&class(&subject, &ontology, &format!("Deal{i}")))
            .await
            .unwrap();
    }
    store
        .add_resource(&class(
            "did:ad:zz-row-class-medewerker",
            &other,
            "Medewerker",
        ))
        .await
        .unwrap();
    let is_medewerker = |s: &String| s.ends_with("zz-row-class-medewerker");

    let opts = |parents: &[&str]| SearchOpts {
        parents: Some(parents.iter().map(|p| p.to_string()).collect()),
        filters: Some(HashMap::from([(
            urls::IS_A.to_string(),
            urls::CLASS.to_string(),
        )])),
        limit: Some(30),
        ..Default::default()
    };
    let picker = opts(&[&drive, "https://atomicdata.dev"]);
    for q in ["medew", "medewerker", "Medewerker"] {
        let hits = subjects(&query(&store, q, &picker).unwrap());
        assert!(hits.iter().any(is_medewerker), "{q:?} missed it: {hits:?}");
    }

    // Empty query: the first parent's classes first, though their subject
    // sorts last; then the next parent's; atomicdata.dev only after those.
    let hits = subjects(
        &query(
            &store,
            "",
            &opts(&[&other, &ontology, "https://atomicdata.dev"]),
        )
        .unwrap(),
    );
    assert!(is_medewerker(&hits[0]), "{hits:?}");
    assert!(hits[1].contains("row-class-00"), "{hits:?}");
    assert_eq!(hits.len(), 30);
    assert!(
        !hits.iter().any(|h| h.contains("atomicdata.dev")),
        "{hits:?}"
    );

    let hits = subjects(&query(&store, "", &opts(&["https://atomicdata.dev", &other])).unwrap());
    assert!(hits[0].starts_with("https://atomicdata.dev/"), "{hits:?}");
}

#[tokio::test]
#[timeout(120000)]
async fn quotes_exclusions_and_alternatives() {
    let (store, drive) = setup_store("syntax").await;
    let with_text = |name: &'static str, text: &'static str| {
        let extra = vec![(urls::DESCRIPTION, Value::Markdown(text.into()))];
        note_with(&store, &drive, name, extra)
    };
    let network = with_text("Plan", "The heating network, in the village").await;
    let reversed = with_text("Plan two", "A network for heating").await;
    let budget = with_text("Budgets", "Costs of the village").await;
    let find = |q: &str| {
        let mut found = subjects(&query(&store, q, &opts_parents(&drive)).unwrap());
        found.sort();
        found
    };
    let set = |ids: &[&String]| {
        let mut ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
        ids.sort();
        ids
    };

    assert_eq!(find("heating network"), set(&[&network, &reversed]));
    assert_eq!(find("\"heating network\""), set(&[&network]));
    // Across punctuation, not across fields.
    assert_eq!(find("\"network in the\""), set(&[&network]));
    assert!(find("\"plan the\"").is_empty());
    // Quoted is as spelled: no typos, no longer words.
    assert_eq!(find("budget"), set(&[&budget]));
    assert!(find("\"budget\"").is_empty());

    assert_eq!(find("village -heating"), set(&[&budget]));
    assert_eq!(find("plan -\"heating network\""), set(&[&reversed]));
    // Leaving out is exact too: `-budget` keeps `budgets`.
    assert_eq!(find("village -budget"), set(&[&network, &budget]));

    assert_eq!(find("budgets OR two"), set(&[&budget, &reversed]));
    // One alternative fails on its quotes, the other still counts.
    assert_eq!(
        find("\"network heating\" OR village"),
        set(&[&network, &budget])
    );
    assert_eq!(find("plan OR heating").len(), 2, "each document once");

    // Only something to leave out: nothing to look for, unless a filter lists.
    assert!(find("-heating").is_empty());
    let folders = |q: &str| {
        let opts = opts_filter(&drive, urls::IS_A, urls::FOLDER);
        let found = subjects(&query(&store, q, &opts).unwrap());
        [&network, &reversed, &budget].map(|id| found.contains(id))
    };
    assert_eq!(folders("-heating"), [false, false, true]);
    assert_eq!(folders("-\"heating network\""), [false, true, true]);
}

#[tokio::test]
#[timeout(120000)]
async fn quoted_words_are_found_in_a_documents_body() {
    let (store, drive) = setup_store("syntax_body").await;
    let id = note(&store, &drive, "Letter").await;
    let doc = crate::loro::AtomicLoroDoc::from_snapshot(
        &store.get_loro_snapshot(&id.as_str().into()).unwrap(),
    )
    .unwrap();
    doc.doc()
        .get_text("documentContent")
        .insert(0, "xylophone lessons for all")
        .unwrap();
    doc.doc().commit();
    crate::sync::ws_apply::apply_state_update(&store, &id, &doc.export_snapshot())
        .await
        .unwrap();
    let find = |q: &str| subjects(&query(&store, q, &opts_parents(&drive)).unwrap());
    assert_eq!(find("xylophone lessons"), vec![id.clone()]);
    assert_eq!(find("\"xylophone lessons\""), vec![id.clone()]);
    assert!(find("\"lessons xylophone\"").is_empty());

    super::rebuild_search_index(&store).unwrap();
    assert_eq!(
        find("xylophone"),
        vec![id.clone()],
        "a rebuild keeps the body"
    );

    super::rebuild_search_index_later(&store, "test").unwrap();
    while super::index_pending(&store, 50).await.unwrap() > 0 {}
    assert_eq!(find("xylophone"), vec![id], "so does one in the background");
}

async fn add_text(store: &Db, drive: &str, subject: &str, name: &str, text: &str) {
    let mut resource = plain(store, drive, subject, name, text);
    resource
        .set_unsafe(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::FOLDER.into()]),
        )
        .unwrap();
    store.add_resource(&resource).await.unwrap();
}

/// The hits of `q`, and how many resources it read more than `like` does: the
/// same search without words in a row, so without the reads of scope and trash.
fn extra_reads(store: &Db, q: &str, like: &str, opts: &SearchOpts) -> (Vec<String>, usize) {
    let run = |q: &str| {
        store.reset_fetch_counters();
        let hits = subjects(&query(store, q, opts).unwrap());
        (hits, store.get_resource_shallow_call_count())
    };
    let (_, usual) = run(like);
    let (hits, reads) = run(q);
    (hits, reads.saturating_sub(usual))
}

#[tokio::test]
#[timeout(120000)]
async fn one_query_reads_a_bounded_number_of_texts() {
    let (store, drive) = setup_store("phrase_cap").await;
    let max = super::MAX_PHRASE_READS;
    let incomplete = |q: &str, opts: &SearchOpts| {
        let (_, timings) = super::query_timed(&store, q, opts).unwrap();
        timings.incomplete
    };
    for i in 0..max + 10 {
        let subject = format!("atomic:cap-{i:04}");
        add_text(&store, &drive, &subject, "Item", "heating network").await;
    }
    // Longer, so these score lower and come last. The first would do, but
    // only its text can tell.
    let unread = "network for heating, and a good many other words";
    let no_read = "heating, and a good many other words besides that";
    add_text(&store, &drive, "atomic:cap-x", "Item", unread).await;
    add_text(&store, &drive, "atomic:cap-y", "Item", no_read).await;

    let opts = opts_parents(&drive);
    let nowhere = "\"network heating\"";
    let (hits, reads) = extra_reads(&store, nowhere, "network heating", &opts);
    assert!(hits.is_empty(), "{hits:?}");
    assert_eq!(reads, max);
    assert!(incomplete(nowhere, &opts));
    assert!(!incomplete("network heating", &opts), "needs no reads");
    assert!(
        !incomplete("\"heating network\"", &opts),
        "a full page before the reads run out"
    );

    let left_out = "heating -\"heating network\"";
    let (hits, reads) = extra_reads(&store, left_out, "heating", &opts);
    assert_eq!(hits, ["atomic:cap-y"]);
    assert_eq!(reads, max);
    assert!(incomplete(left_out, &opts));

    let mut opts = opts_filter(&drive, urls::IS_A, urls::FOLDER);
    opts.limit = Some(1000);
    let (hits, reads) = extra_reads(&store, "-\"heating network\"", "", &opts);
    assert!(hits.contains(&"atomic:cap-y".to_string()), "{hits:?}");
    assert!(!hits.contains(&"atomic:cap-x".to_string()), "{hits:?}");
    assert_eq!(reads, max);
    assert!(incomplete("-\"heating network\"", &opts));
    assert!(!incomplete("", &opts));
}

#[tokio::test]
#[timeout(120000)]
async fn spending_the_last_read_is_not_incomplete() {
    let (store, drive) = setup_store("phrase_exact").await;
    for i in 0..super::MAX_PHRASE_READS {
        let subject = format!("atomic:exact-{i:04}");
        add_text(&store, &drive, &subject, "Item", "heating network").await;
    }
    let incomplete = || {
        let opts = opts_parents(&drive);
        let (hits, timings) = super::query_timed(&store, "\"network heating\"", &opts).unwrap();
        assert!(hits.is_empty());
        timings.incomplete
    };
    assert!(!incomplete());
    add_text(&store, &drive, "atomic:one-more", "Item", "heating network").await;
    assert!(incomplete());
}

#[tokio::test]
#[timeout(120000)]
async fn only_texts_that_can_hold_the_left_out_words_are_read() {
    let (store, drive) = setup_store("phrase_reads").await;
    let other = "atomic:other-drive";
    for (subject, name, text) in [
        ("atomic:a-in-a-row", "Budget", "the old version"),
        ("atomic:a-apart", "Budget", "this version is old"),
        ("atomic:a-one-word", "Budget", "the old one"),
        ("atomic:a-two-fields", "Budget old", "version two"),
    ] {
        add_text(&store, &drive, subject, name, text).await;
    }
    let q = "budget -\"old version\"";
    let (mut hits, reads) = extra_reads(&store, q, "budget", &opts_parents(&drive));
    hits.sort();
    let kept = ["atomic:a-apart", "atomic:a-one-word", "atomic:a-two-fields"];
    assert_eq!(hits, kept);
    assert_eq!(reads, 2);

    // A list stops at its limit, and does not read what is out of scope.
    for i in 0..20 {
        let subject = format!("atomic:0-{i:02}");
        add_text(&store, other, &subject, "Item", "version of old").await;
        let subject = format!("atomic:b-{i:02}");
        add_text(&store, &drive, &subject, "Item", "version of old").await;
    }
    let mut opts = opts_filter(&drive, urls::IS_A, urls::FOLDER);
    opts.limit = Some(5);
    let q = "-\"old version\"";
    let (hits, reads) = extra_reads(&store, q, "", &opts);
    assert_eq!(hits[..3], kept);
    assert_eq!(hits[3..], ["atomic:b-00", "atomic:b-01"]);
    assert_eq!(reads, 4);

    // Several parents: still in their order, and only the first ones are read.
    opts.parents = Some(vec![drive.clone(), other.into()]);
    opts.limit = Some(25);
    let (hits, reads) = extra_reads(&store, q, "", &opts);
    assert_eq!(hits[..3], kept);
    assert_eq!(hits[3], "atomic:b-00");
    assert_eq!(hits[22], "atomic:b-19");
    assert_eq!(hits[23..], ["atomic:0-00", "atomic:0-01"]);
    assert_eq!(reads, 24);
}

/// A resource removed after it was filed is not looked up, which would ask its
/// server for it while the batch holds its locks.
#[tokio::test]
async fn index_pending_drops_the_marker_of_a_removed_resource() {
    let (store, _) = setup_store("pending_removed").await;
    while super::index_pending(&store, 50).await.unwrap() > 0 {}
    let mut transaction = super::Transaction::new();
    transaction.push(super::pending_marker("https://example.invalid/gone"));
    store.apply_transaction(&mut transaction).unwrap();

    store.reset_fetch_counters();
    assert_eq!(super::index_pending(&store, 50).await.unwrap(), 1);
    assert_eq!(store.get_resource_call_count(), 0);
    assert_eq!(super::index_pending(&store, 50).await.unwrap(), 0);
}
