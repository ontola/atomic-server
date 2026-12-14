//! Vault storage layout shared by clients and the upload service.
//! Callers validate and normalize the drive pseudonym and device public key.
//! Padding the numbers keeps segment 2 before 10 in lexical listings. During
//! restore, checkpoints sort before lanes so readers can choose an anchor first.

/// Every object for a drive, across every device lane.
///
/// Restore must span lanes: each device appends only to its own, so importing
/// one lane's prefix would silently drop every other device's history.
pub fn drive_prefix(drive: &str) -> String {
    format!("vault/{drive}/")
}

/// Where a device's lane objects live for a drive.
pub fn lane_prefix(drive: &str, device: &str) -> String {
    format!("vault/{drive}/lanes/{device}/")
}

/// The object key for one segment of one device's lane.
pub fn segment_key(drive: &str, device: &str, segment: u32) -> String {
    format!("{}seg-{segment:06}.pack", lane_prefix(drive, device))
}

/// Where a drive's checkpoints live.
pub fn checkpoint_prefix(drive: &str) -> String {
    format!("vault/{drive}/checkpoints/")
}

/// The object key for one checkpoint.
pub fn checkpoint_key(drive: &str, checkpoint_n: u64) -> String {
    format!("{}ckpt-{checkpoint_n:06}.loro", checkpoint_prefix(drive))
}

/// The segment number in a lane object key, if it is one.
pub fn parse_segment_key(object_key: &str) -> Option<(String, u32)> {
    let rest = object_key.split("/lanes/").nth(1)?;
    let (device, file) = rest.split_once('/')?;
    let number = file.strip_prefix("seg-")?.strip_suffix(".pack")?;
    Some((device.to_string(), number.parse().ok()?))
}

/// The checkpoint number in a checkpoint object key, if it is one.
pub fn parse_checkpoint_key(object_key: &str) -> Option<u64> {
    let file = object_key.split("/checkpoints/").nth(1)?;
    file.strip_prefix("ckpt-")?
        .strip_suffix(".loro")?
        .parse()
        .ok()
}

/// Where a drive's file objects live. Inside the drive prefix, so removing a
/// drive's vault removes its files, and per vault, so nothing is shared.
pub fn blob_prefix(drive: &str) -> String {
    format!("vault/{drive}/blobs/")
}

/// The object key for one sealed chunk of a file, by keyed-hash id (hex).
pub fn blob_object_key(drive: &str, id_hex: &str, chunk: u32) -> String {
    format!("{}{id_hex}/{chunk:06}", blob_prefix(drive))
}

/// The keyed id and chunk number in a blob object key, if it is one.
pub fn parse_blob_key(object_key: &str) -> Option<(String, u32)> {
    let rest = object_key.split("/blobs/").nth(1)?;
    let (id, chunk) = rest.split_once('/')?;
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some((id.to_ascii_lowercase(), chunk.parse().ok()?))
}

/// The index accompanying a checkpoint.
pub fn index_key(drive: &str, checkpoint_n: u64) -> String {
    format!("vault/{drive}/indexes/ckpt-{checkpoint_n:06}.idx")
}

/// The compression dictionary for a key epoch.
pub fn dictionary_key(drive: &str, epoch: u32) -> String {
    format!("vault/{drive}/dictionaries/dict-{epoch}.zstd")
}

// Heads are files, so their parts need a separate sibling directory.
fn part_suffixes(key: &str) -> Option<(&'static str, &'static str)> {
    let (stem, _) = key.rsplit_once('.')?;
    let (prefix, number) = stem.rsplit_once('-')?;
    if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if prefix.ends_with("/checkpoints/ckpt") {
        return Some((".loro", ".image"));
    }
    let (lanes, device) = prefix.strip_suffix("/seg")?.rsplit_once('/')?;
    (lanes.ends_with("/lanes") && !device.is_empty()).then_some((".pack", ".part"))
}

/// The key of part `index` of a checkpoint or segment.
pub fn part_key(object_key: &str, index: u32) -> Option<String> {
    let (head, part) = part_suffixes(object_key)?;
    let base = object_key.strip_suffix(head)?;
    Some(format!("{base}{part}/{index:06}"))
}

/// The head key and the part's index, if it is a part key.
pub fn parse_part_key(object_key: &str) -> Option<(String, u32)> {
    let (dir, index) = object_key.rsplit_once('/')?;
    if index.len() != 6 || !index.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (head, part) = part_suffixes(dir)?;
    let base = dir.strip_suffix(part)?;
    Some((format!("{base}{head}"), index.parse().ok()?))
}
