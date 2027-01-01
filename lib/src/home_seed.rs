//! What a private drive ("home") says when this device makes it while another
//! may hold the real one.
//!
//! Each property is its own first operation (Lamport time 0) under a small peer
//! ID made from its content, so whatever a person ever wrote wins from it when
//! the two are merged. The web app does the same and explains it in
//! `browser/lib/src/home-seed.ts`. The hash and the operations are permanent,
//! and equal there. This side does not write the lists: a drive waits until the
//! real home is here, see `Db::holds_private_drive`.

use crate::{errors::AtomicResult, loro::AtomicLoroDoc, urls, Value};

const CONTEXT: &str = "atomic home seed v1";

/// 32 bits, so it loses from an ordinary random 64-bit peer ID.
fn peer_id(prop: &str, value: &serde_json::Value) -> AtomicResult<u64> {
    let content = serde_jcs::to_string(&(prop, value))
        .map_err(|e| format!("Could not canonicalize a home seed: {e}"))?;
    let hash = blake3::hash(format!("{CONTEXT}\n{content}").as_bytes());
    let [a, b, c, d, ..] = *hash.as_bytes();
    Ok(u32::from_be_bytes([a, b, c, d]).into())
}

/// The start content of the private drive of `agent`.
pub(crate) fn content(agent: &str) -> [(&'static str, Value); 5] {
    [
        (urls::IS_A, vec![urls::DRIVE.to_string()].into()),
        (urls::NAME, Value::String("My drive".into())),
        (urls::WRITE, vec![agent.to_string()].into()),
        (urls::READ, vec![agent.to_string()].into()),
        (
            urls::DESCRIPTION,
            Value::String("Your personal drive.".into()),
        ),
    ]
}

/// [`content`] as a seed: a Loro update.
pub(crate) fn home_seed(agent: &str) -> AtomicResult<Vec<u8>> {
    let err = |e: loro::LoroError| format!("Could not write a home seed: {e}");
    let home = AtomicLoroDoc::new();
    for (prop, value) in content(agent) {
        let doc = AtomicLoroDoc::new();
        let map = doc.doc().get_map("properties");
        if let Value::ResourceArray(items) = value {
            let items: Vec<String> = items.iter().map(|item| item.to_string()).collect();
            doc.set_peer_id(peer_id(prop, &items.clone().into())?)?;
            let list = map
                .insert_container(prop, loro::LoroList::new())
                .map_err(err)?;
            for item in items {
                list.push(item).map_err(err)?;
            }
        } else {
            let text = value.to_string();
            doc.set_peer_id(peer_id(prop, &text.as_str().into())?)?;
            map.insert(prop, text).map_err(err)?;
        }
        doc.doc()
            .commit_with(loro::CommitOptions::new().timestamp(0));
        home.import_update(&doc.export_all_updates())?;
    }
    Ok(home.export_all_updates())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{agents::Agent, commit::CommitBuilder, genesis::GenesisCert, Commit, Db};

    /// The first commit of the private drive of `agent`, with this content.
    pub(crate) async fn home_from(store: &Db, agent: &Agent, content: Vec<u8>) -> Commit {
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set_loro_update(content);
        let key = crate::agents::decode_base64(&agent.public_key).unwrap();
        let cert = GenesisCert::for_private_drive(key.try_into().unwrap());
        Commit::create_did_with_cert(builder, agent, store, Some(cert))
            .await
            .unwrap()
    }

    /// The private drive as the web app makes it for a new identity: all in its
    /// first commit. Shared with a friend.
    pub(crate) async fn real_home(store: &Db, agent: &Agent) -> Commit {
        let rights = vec![agent.subject.to_string(), "atomic:agent:friend".into()];
        let doc = AtomicLoroDoc::new();
        for (prop, value) in [
            (urls::GENESIS, Value::String("set when signed".into())),
            (urls::IS_A, vec![urls::DRIVE.to_string()].into()),
            (urls::NAME, Value::String("Bob's Drive".into())),
            (urls::WRITE, rights.clone().into()),
            (urls::READ, rights.into()),
            (urls::DESCRIPTION, Value::String("my own words".into())),
        ] {
            doc.set_property(prop, &value).unwrap();
        }
        doc.commit();
        home_from(store, agent, doc.export_all_updates()).await
    }

    /// The same operations are in `browser/lib/src/home-seed.test.ts`. They are
    /// permanent: devices on different versions have to write the same.
    #[test]
    fn a_seed_has_the_operations_the_web_app_gives_it() {
        let home = AtomicLoroDoc::new();
        home.import_update(&home_seed("atomic:agent:me").unwrap())
            .unwrap();
        let doc = home.doc();
        let mut written: Vec<String> = doc
            .export_json_updates_without_peer_compression(&Default::default(), &doc.oplog_vv())
            .unwrap()
            .changes
            .iter()
            .map(|change| {
                format!(
                    "{} {} {} {}",
                    change.id.peer,
                    change.lamport,
                    change.timestamp,
                    serde_json::to_string(&change.ops)
                        .unwrap()
                        .replace(&format!("@{}:", change.id.peer), "@0:")
                )
            })
            .collect();
        written.sort();
        assert_eq!(
            written,
            [
                r#"1219911425 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/read","value":"🦜:cid:0@0:List"},"counter":0},{"container":"cid:0@0:List","content":{"type":"insert","pos":0,"value":["atomic:agent:me"]},"counter":1}]"#,
                r#"1246254023 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/description","value":"Your personal drive."},"counter":0}]"#,
                r#"2000635038 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/isA","value":"🦜:cid:0@0:List"},"counter":0},{"container":"cid:0@0:List","content":{"type":"insert","pos":0,"value":["https://atomicdata.dev/classes/Drive"]},"counter":1}]"#,
                r#"3253101345 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/write","value":"🦜:cid:0@0:List"},"counter":0},{"container":"cid:0@0:List","content":{"type":"insert","pos":0,"value":["atomic:agent:me"]},"counter":1}]"#,
                r#"364465489 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/name","value":"My drive"},"counter":0}]"#,
            ]
        );
    }
}
