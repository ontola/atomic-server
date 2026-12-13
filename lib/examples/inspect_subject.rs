//! Diagnostic: everything a redb store holds about one subject. Read-only.
//!
//! Prints the resource row, the Loro snapshot, PluginMeta keys naming the
//! subject (vault tombstones, lanes, known lists), its commit envelopes, the
//! number of resources whose parent it is, and a scan of every table for the
//! subject's id, so a row in an unexpected place still shows up.
//!
//! ```sh
//! cargo run -p atomic_lib --features db-redb --example inspect_subject -- \
//!     <store-dir-or-atomic.redb> <subject>
//! ```
//!
//! The file is opened with redb's `ReadOnlyDatabase`, which never writes. If
//! that is refused (the app still has it open, or it was not shut down
//! cleanly and needs a repair), the file is copied to a temp dir and the copy
//! is opened and repaired there; the original is never touched. Quit the app
//! first for a consistent read: a copy of a file in use can be torn. An encrypted
//! store (desktop at-rest key) cannot be read by this tool.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use atomic_lib::resources::PropVals;
use atomic_lib::urls;
use redb::{ReadableDatabase, ReadableTable, TableDefinition, TableHandle};

const MAX_SHOWN: usize = 300;

fn main() {
    let mut args = std::env::args().skip(1);
    let usage = "usage: inspect_subject <store-dir-or-atomic.redb> <subject>";
    let path = PathBuf::from(args.next().expect(usage));
    let subject = args.next().expect(usage);
    let file = if path.is_dir() {
        path.join("atomic.redb")
    } else {
        path
    };

    let id = bare_id(&subject);
    let mut spellings = vec![format!("atomic:{id}"), format!("did:ad:{id}")];
    if !spellings.contains(&subject) {
        spellings.push(subject.clone());
    }

    let (db, _tmp) = open(&file);
    let tx = db.begin_read().expect("begin read transaction");
    println!("file: {}", file.display());
    println!("id:   {id}");

    section("resources row");
    let resources = table(&tx, "resources_v3");
    for s in &spellings {
        match resources
            .as_ref()
            .and_then(|t| t.get(s.as_bytes()).ok().flatten())
        {
            None => println!("{s}: no row"),
            Some(v) => {
                let raw = decode(v.value());
                print!("{s}: row, {} bytes", v.value().len());
                match raw.as_deref().map(rmp_serde::from_slice::<PropVals>) {
                    Some(Ok(pv)) => {
                        println!(", {} props", pv.len());
                        for p in [
                            urls::NAME,
                            urls::IS_A,
                            urls::PARENT,
                            urls::CREATED_BY,
                            urls::LAST_COMMIT,
                        ] {
                            let v = pv.get(p).map(|v| v.to_string());
                            println!("    {:<12} {}", short(p), v.as_deref().unwrap_or("-"));
                        }
                        let mut keys: Vec<_> = pv.keys().map(|k| short(k)).collect();
                        keys.sort();
                        println!("    props: {}", keys.join(", "));
                    }
                    Some(Err(e)) => println!(", could not decode propvals: {e}"),
                    None => println!(", value codec not readable (snapshot delta?)"),
                }
            }
        }
    }

    section("loro snapshot");
    let snapshots = table(&tx, "loro_snapshots");
    for s in &spellings {
        match snapshots
            .as_ref()
            .and_then(|t| t.get(s.as_bytes()).ok().flatten())
        {
            None => println!("{s}: no snapshot"),
            Some(v) => {
                let b = v.value();
                let codec = match (b.first(), b.get(1)) {
                    (Some(0), Some(0)) => "raw",
                    (Some(0), Some(1)) => "deflate",
                    (Some(0), Some(2 | 3)) => "delta on genesis commit",
                    (Some(0), _) => "unknown codec",
                    _ => "legacy uncompressed",
                };
                println!("{s}: {} bytes ({codec})", b.len());
            }
        }
    }

    section("plugin_meta keys containing the id");
    if let Some(t) = table(&tx, "plugin_meta") {
        let mut n = 0;
        for row in t.iter().expect("iter plugin_meta") {
            let (k, v) = row.expect("row");
            if contains(k.value(), id.as_bytes()) {
                n += 1;
                println!("{}\n    = {}", show(k.value()), show(v.value()));
            }
        }
        println!("({n} keys)");
    }
    for name in ["did_mapping", "drive_mapping"] {
        section(&format!("{name} rows containing the id"));
        if let Some(t) = table(&tx, name) {
            for row in t.iter().expect("iter") {
                let (k, v) = row.expect("row");
                if contains(k.value(), id.as_bytes()) || contains(v.value(), id.as_bytes()) {
                    println!("{} = {}", show(k.value()), show(v.value()));
                }
            }
        }
    }

    section("envelopes");
    if let Some(t) = table(&tx, "envelopes_v1") {
        for s in &spellings {
            let mut prefix = s.as_bytes().to_vec();
            prefix.push(0);
            let mut rows = Vec::new();
            for row in t.iter().expect("iter envelopes") {
                let (k, v) = row.expect("row");
                if k.value().starts_with(&prefix) {
                    rows.push((k.value().to_vec(), v.value().to_vec()));
                }
            }
            println!("{s}: {} envelopes", rows.len());
            let destroys = rows.iter().filter(|(_, v)| envelope(v).3).count();
            if destroys > 0 {
                println!("    ** {destroys} destroy commit(s) **");
            }
            for (k, v) in rows.iter().rev().take(5) {
                let ts = k
                    .get(prefix.len()..prefix.len() + 8)
                    .map(|b| u64::from_be_bytes(b.try_into().unwrap()));
                let (created, signer, genesis, destroy) = envelope(v);
                println!(
                    "    key createdAt {:?} json createdAt {created} signer {signer} genesis {genesis} destroy {destroy}",
                    ts
                );
            }
        }
    }

    section("commit resources (rows atomic:commit:* whose subject is this)");
    if let Some(t) = &resources {
        let mut commits = Vec::new();
        for row in t.iter().expect("iter resources") {
            let (k, v) = row.expect("row");
            let key = String::from_utf8_lossy(k.value()).to_string();
            if !(key.starts_with("atomic:commit:") || key.starts_with("did:ad:commit:")) {
                continue;
            }
            let Some(pv) =
                decode(v.value()).and_then(|b| rmp_serde::from_slice::<PropVals>(&b).ok())
            else {
                continue;
            };
            let subj = pv
                .get(urls::SUBJECT)
                .map(|v| v.to_string())
                .unwrap_or_default();
            let subj = subj.split(['?', '#']).next().unwrap_or_default();
            if !spellings.iter().any(|s| s == subj) {
                continue;
            }
            let get = |p: &str| pv.get(p).map(|v| v.to_string()).unwrap_or("-".into());
            commits.push((
                get(urls::CREATED_AT),
                get(urls::SIGNER),
                get(urls::IS_GENESIS),
                get(urls::DESTROY),
                key,
            ));
        }
        commits.sort_by_key(|c| c.0.parse::<i64>().unwrap_or(0));
        println!("{} commit rows", commits.len());
        let destroys = commits.iter().filter(|c| c.3 == "true").count();
        if destroys > 0 {
            println!("    ** {destroys} destroy commit(s) **");
        }
        for (created, signer, genesis, destroy, key) in commits.iter().rev().take(5) {
            println!("    createdAt {created} signer {signer} genesis {genesis} destroy {destroy}\n      {key}");
        }
    }

    section("children (parent = subject)");
    if let Some(t) = &resources {
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        let mut undecodable = 0;
        for row in t.iter().expect("iter resources") {
            let (_, v) = row.expect("row");
            let Some(pv) =
                decode(v.value()).and_then(|b| rmp_serde::from_slice::<PropVals>(&b).ok())
            else {
                undecodable += 1;
                continue;
            };
            if let Some(parent) = pv.get(urls::PARENT) {
                let p = parent.to_string();
                let p = p.split(['?', '#']).next().unwrap_or_default();
                if spellings.iter().any(|s| s == p) {
                    *counts.entry(p.to_string()).or_default() += 1;
                }
            }
        }
        for s in &spellings {
            println!("{s}: {}", counts.get(s).copied().unwrap_or(0));
        }
        if undecodable > 0 {
            println!("({undecodable} resource rows could not be decoded)");
        }
    }

    section("all tables: rows whose key or value contains the id");
    let mut names: Vec<String> = tx
        .list_tables()
        .expect("list tables")
        .map(|h| h.name().to_string())
        .collect();
    names.sort();
    for name in names {
        let Some(t) = table(&tx, &name) else {
            println!(
                "{:>8} {:>8} {:>8}  {name} (not a bytes table, skipped)",
                "-", "-", "-"
            );
            continue;
        };
        let (mut total, mut in_key, mut in_val) = (0usize, 0usize, 0usize);
        for row in t.iter().expect("iter") {
            let (k, v) = row.expect("row");
            total += 1;
            if contains(k.value(), id.as_bytes()) {
                in_key += 1;
            } else if decode(v.value())
                .map(|b| contains(&b, id.as_bytes()))
                .unwrap_or_else(|| contains(v.value(), id.as_bytes()))
            {
                in_val += 1;
            }
        }
        println!("{total:>8} {in_key:>8} {in_val:>8}  {name}");
    }
    println!("(columns: rows, id in key, id in value only)");
}

/// Open read-only; failing that, open a repaired copy in a temp dir.
fn open(file: &Path) -> (Box<dyn ReadableDatabase>, Option<PathBuf>) {
    match redb::ReadOnlyDatabase::open(file) {
        Ok(db) => {
            println!("opened read-only");
            (Box::new(db), None)
        }
        Err(e) => {
            println!("read-only open refused ({e}); using a repaired copy");
            let dir = std::env::temp_dir().join(format!("inspect_subject_{}", std::process::id()));
            std::fs::create_dir_all(&dir).expect("temp dir");
            let copy = dir.join("atomic.redb");
            std::fs::copy(file, &copy).expect("copy database");
            let db = redb::Database::open(&copy).expect("open copy");
            println!("copy: {}", copy.display());
            (Box::new(db), Some(copy))
        }
    }
}

type Table = redb::ReadOnlyTable<&'static [u8], &'static [u8]>;

fn table(tx: &redb::ReadTransaction, name: &str) -> Option<Table> {
    tx.open_table(TableDefinition::<&[u8], &[u8]>::new(name))
        .ok()
}

/// The value as written, undoing `compressed_kv`'s raw/deflate codecs. A
/// snapshot delta needs its genesis commit to rebuild, so gives `None`.
fn decode(v: &[u8]) -> Option<Vec<u8>> {
    match (v.first(), v.get(1)) {
        (Some(0), Some(0)) => Some(v[2..].to_vec()),
        (Some(0), Some(1)) => miniz_oxide::inflate::decompress_to_vec(&v[2..]).ok(),
        (Some(0), _) => None,
        _ => Some(v.to_vec()),
    }
}

/// (createdAt, signer, isGenesis, destroy) of an envelope row.
fn envelope(v: &[u8]) -> (String, String, bool, bool) {
    let json: serde_json::Value = decode(v)
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let get = |p: &str| json.get(p).cloned().unwrap_or_default();
    (
        get(urls::CREATED_AT).to_string(),
        get(urls::SIGNER).as_str().unwrap_or("-").to_string(),
        get(urls::IS_GENESIS).as_bool().unwrap_or(false),
        get(urls::DESTROY).as_bool().unwrap_or(false),
    )
}

fn bare_id(subject: &str) -> String {
    let s = subject.split(['?', '#']).next().unwrap_or_default();
    s.strip_prefix("atomic:")
        .or_else(|| s.strip_prefix("did:ad:"))
        .unwrap_or(s)
        .to_string()
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && hay.windows(needle.len()).any(|w| w == needle)
}

fn show(b: &[u8]) -> String {
    let text = std::str::from_utf8(b)
        .ok()
        .filter(|s| !s.chars().any(|c| c.is_control() && c != '\n' && c != '\t'));
    let s = match text {
        Some(s) => s.to_string(),
        None => {
            let printable: String = b
                .iter()
                .map(|&c| {
                    if c.is_ascii_graphic() || c == b' ' {
                        c as char
                    } else {
                        '.'
                    }
                })
                .collect();
            format!("[{} bytes, binary] {printable}", b.len())
        }
    };
    if s.chars().count() > MAX_SHOWN {
        let cut: String = s.chars().take(MAX_SHOWN).collect();
        format!("{cut}... ({} bytes)", b.len())
    } else {
        s
    }
}

fn short(url: &str) -> String {
    url.rsplit('/').next().unwrap_or(url).to_string()
}

fn section(title: &str) {
    println!("\n== {title}");
}
