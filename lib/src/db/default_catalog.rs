//! The bundled, public ontology and its indexes, prepared by the normal Rust
//! importer. New browser databases install these logical rows in one encrypted
//! redb transaction. Existing databases merge defaults through the importer.

use super::{
    trees::{Method, Operation, Tree},
    Db, DEFAULTS_FINGERPRINT_KEY,
};
use crate::{errors::AtomicResult, Storelike, Subject};

const CATALOG_DIGEST: &str = include_str!("../../defaults/catalog.blake3");
thread_local! {
    static CATALOG: std::cell::Cell<Option<Vec<u8>>> = const { std::cell::Cell::new(None) };
}

/// Offer the optional public catalog to the next empty database opened on
/// this worker. A stale, incomplete or otherwise different asset is ignored.
pub fn set_default_catalog(bytes: Vec<u8>) -> bool {
    let valid = blake3::hash(&bytes).to_hex().as_str() == CATALOG_DIGEST.trim();
    CATALOG.set(valid.then_some(bytes));
    valid
}
const TABLES: [Tree; 7] = [
    Tree::Resources,
    Tree::LoroSnapshots,
    Tree::PropValSub,
    Tree::ValPropSub,
    Tree::SearchPostings,
    Tree::SearchDocs,
    Tree::SearchTrigrams,
];

pub(super) fn eligible(db: &Db) -> AtomicResult<bool> {
    // When the ontology is hosted on this server, the importer rewrites
    // non-vocabulary subjects on atomicdata.dev to internal paths.
    if Subject::from_raw("https://atomicdata.dev/", db.base_domain.as_deref()).is_internal() {
        return Ok(false);
    }
    // Resources is first, so an ordinary reopen only checks that table.
    for tree in Tree::ALL {
        if db.kv.len(tree)? != 0 {
            return Ok(false);
        }
    }
    Ok(true)
}

type TableRows<'a> = (&'a str, Vec<(&'a [u8], &'a [u8])>);

pub(super) async fn install(db: &Db) -> AtomicResult<()> {
    let Some(catalog) = CATALOG.take() else {
        return Ok(());
    };
    let fingerprint = crate::populate::defaults_fingerprint();
    // With an older bundled catalog the normal bootstrap imports the new defaults.
    let Some(compressed) = catalog.strip_prefix(fingerprint.as_bytes()) else {
        return Ok(());
    };
    let bytes = miniz_oxide::inflate::decompress_to_vec(compressed)
        .map_err(|e| format!("Could not decompress the embedded default catalog: {e:?}"))?;
    let tables: Vec<TableRows<'_>> = rmp_serde::from_slice(&bytes)
        .map_err(|e| format!("Could not decode the embedded default catalog: {e}"))?;
    db.begin_batch();
    crate::populate::populate_base_models(db).await?;
    let mut ops = Vec::new();
    for (name, rows) in tables {
        let tree = TABLES
            .iter()
            .find(|tree| tree.name() == name)
            .ok_or_else(|| format!("Unknown table {name} in default catalog"))?;
        for (key, value) in rows {
            if *tree == Tree::Resources && db.kv.get(Tree::Resources, key)?.is_some() {
                // A base model keeps this DB's fresh actor; merge any additional
                // properties through the same writer that the JSON importer uses.
                let subject = String::from_utf8(key.to_vec())?;
                crate::parse::merge_propvals(db, subject, super::encoding::decode_propvals(value)?)
                    .await?;
            } else if matches!(tree, Tree::LoroSnapshots | Tree::Resources) {
                // Inserting an authoritative snapshot also stores its VV. Each
                // exported seed is deterministic and later edits get a fresh peer.
                db.kv.insert(*tree, key, value)?;
            } else {
                ops.push(Operation {
                    tree: *tree,
                    method: Method::Insert,
                    key: key.to_vec(),
                    val: Some(value.to_vec()),
                });
            }
        }
    }
    ops.push(Operation {
        tree: Tree::PluginMeta,
        method: Method::Insert,
        key: DEFAULTS_FINGERPRINT_KEY.to_vec(),
        val: Some(fingerprint.into_bytes()),
    });
    db.kv.apply_batch(&ops)?;
    db.commit_batch()
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::super::{
        kv_store::{KvPair, KvStore},
        redb_store::RedbStore,
    };
    use super::*;
    use serde::Serialize;
    const BUNDLED: &[u8] = include_bytes!("../../defaults/catalog.msgpack.deflate");
    use std::{collections::BTreeMap, sync::Arc};

    fn empty_db() -> Db {
        Db::from_kv(
            Default::default(),
            Arc::new(RedbStore::new_memory().unwrap()),
            None,
        )
    }

    fn rows(kv: &dyn KvStore, tree: Tree) -> Vec<KvPair> {
        kv.iter_tree(tree)
            .map(|row| {
                let (k, mut v) = row.unwrap();
                if tree == Tree::Resources {
                    // Keep the domain guard in eligible() in sync with all seed origins.
                    let subject = url::Url::parse(std::str::from_utf8(&k).unwrap()).unwrap();
                    assert_eq!(subject.host_str(), Some("atomicdata.dev"));
                    // Stored PropVals are HashMaps. Their map order is immaterial.
                    let ordered: BTreeMap<String, crate::Value> =
                        rmp_serde::from_slice(&v).unwrap();
                    v = rmp_serde::to_vec(&ordered).unwrap();
                }
                (k, v)
            })
            .collect()
    }

    #[tokio::test]
    #[ignore = "regenerates lib/defaults/catalog.msgpack.deflate"]
    async fn regenerate_default_catalog() {
        let reference = empty_db();
        crate::populate::bootstrap(&reference).await.unwrap();
        // A byte string must remain a byte string even when it is empty.
        struct Bytes(Vec<u8>);
        impl Serialize for Bytes {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_bytes(&self.0)
            }
        }
        let base = empty_db();
        crate::populate::populate_base_models(&base).await.unwrap();
        let tables: Vec<_> = TABLES
            .iter()
            .map(|tree| {
                let entries: Vec<_> = rows(&*reference.kv, *tree)
                    .into_iter()
                    .filter(|(key, _)| {
                        *tree != Tree::LoroSnapshots
                            || !base.kv.contains_key(Tree::Resources, key).unwrap()
                    })
                    .map(|(key, value)| (Bytes(key), Bytes(value)))
                    .collect();
                (tree.name(), entries)
            })
            .collect();
        let packed = rmp_serde::to_vec(&tables).unwrap();
        let mut file = crate::populate::defaults_fingerprint().into_bytes();
        file.extend(miniz_oxide::deflate::compress_to_vec(&packed, 9));
        std::fs::write(
            concat!(env!("CARGO_MANIFEST_DIR"), "/defaults/catalog.blake3"),
            format!("{}\n", blake3::hash(&file).to_hex()),
        )
        .unwrap();
        std::fs::write(
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/defaults/catalog.msgpack.deflate"
            ),
            file,
        )
        .unwrap();
    }

    #[tokio::test]
    async fn catalog_matches_import() {
        let reference = empty_db();
        crate::populate::bootstrap(&reference).await.unwrap();
        let installed = empty_db();
        assert!(eligible(&installed).unwrap());
        assert!(
            set_default_catalog(BUNDLED.to_vec()),
            "regenerate the catalog digest"
        );
        install(&installed).await.unwrap();
        let base = empty_db();
        crate::populate::populate_base_models(&base).await.unwrap();
        for tree in Tree::ALL {
            if matches!(tree, Tree::LoroSnapshots | Tree::VersionVectors) {
                let expected = rows(&*reference.kv, tree);
                let actual = rows(&*installed.kv, tree);
                assert_eq!(expected.len(), actual.len());
                for ((key, old), (other_key, new)) in expected.into_iter().zip(actual) {
                    assert_eq!(key, other_key);
                    if !base.kv.contains_key(Tree::Resources, &key).unwrap() {
                        assert!(
                            old == new,
                            "different {tree} history for {}",
                            String::from_utf8_lossy(&key)
                        );
                    } else if tree == Tree::LoroSnapshots {
                        // Base model construction writes as a fresh actor on each DB.
                        let old = crate::loro::AtomicLoroDoc::from_snapshot(&old).unwrap();
                        let new = crate::loro::AtomicLoroDoc::from_snapshot(&new).unwrap();
                        assert_eq!(old.get_all_properties(), new.get_all_properties());
                        assert_eq!(old.get_all_datatypes(), new.get_all_datatypes());
                        assert_ne!(old.oplog_vv_map(), new.oplog_vv_map());
                        assert_eq!(
                            old.oplog_vv_map().values().sum::<i32>(),
                            new.oplog_vv_map().values().sum::<i32>()
                        );
                    }
                }
                continue;
            }
            assert!(rows(&*reference.kv, tree) == rows(&*installed.kv, tree),
                "{tree} differs; regenerate with cargo test -p atomic_lib --features db --lib regenerate_default_catalog -- --ignored");
        }
        // Old and new clients can edit copies of either kind of model and sync.
        for key in [
            crate::urls::PARENT,
            "https://atomicdata.dev/properties/messages",
        ] {
            let open = |db: &Db| {
                let snapshot = db
                    .kv
                    .get(Tree::LoroSnapshots, key.as_bytes())
                    .unwrap()
                    .unwrap();
                crate::loro::AtomicLoroDoc::from_snapshot(&snapshot).unwrap()
            };
            let old = open(&reference);
            let new = open(&installed);
            assert_ne!(old.doc().peer_id(), new.doc().peer_id());
            old.set_property("fromOld", &crate::Value::String("old".into()))
                .unwrap();
            new.set_property("fromNew", &crate::Value::String("new".into()))
                .unwrap();
            let old_update = old.export_snapshot();
            old.import_update(&new.export_snapshot()).unwrap();
            new.import_update(&old_update).unwrap();
            assert_eq!(old.oplog_vv_map(), new.oplog_vv_map());
            assert_eq!(new.get_string_property("fromOld").as_deref(), Some("old"));
            assert_eq!(old.get_string_property("fromNew").as_deref(), Some("new"));
        }
        assert!(!eligible(&installed).unwrap());
        assert_eq!(
            crate::populate::bootstrap(&installed).await.unwrap(),
            crate::populate::BootstrapOutcome::UpToDate
        );
    }

    #[tokio::test]
    async fn absent_or_untrusted_catalog_uses_the_importer() {
        for offered in [
            None,
            Some(&BUNDLED[..BUNDLED.len() - 1]),
            Some(&b"old catalog"[..]),
        ] {
            let db = empty_db();
            if let Some(bytes) = offered {
                assert!(!set_default_catalog(bytes.to_vec()));
            }
            install(&db).await.unwrap();
            assert!(eligible(&db).unwrap());
            assert_eq!(
                crate::populate::bootstrap(&db).await.unwrap(),
                crate::populate::BootstrapOutcome::Seeded
            );
        }
    }

    #[test]
    fn local_ontology_host_uses_the_importer() {
        let db = empty_db().clone_with_url("https://atomicdata.dev".into());
        assert!(!eligible(&db).unwrap());
    }

    #[test]
    fn database_with_only_pending_writes_is_not_empty() {
        let db = empty_db();
        db.kv.insert(Tree::Outbox, b"pending", b"edit").unwrap();
        assert!(!eligible(&db).unwrap());
    }
}
