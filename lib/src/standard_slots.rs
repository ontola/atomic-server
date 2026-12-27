//! What the app makes by itself in a drive, and exactly how each starts.
//!
//! Keys and contents are permanent once released: devices that disagree on a
//! key make two of a thing, and another content is another seed. Change what
//! one looks like with an ordinary edit after the seed. The TypeScript twin is
//! `browser/lib/src/standard-slots.ts`; both are held to
//! `lib/tests/fixtures/standard-slots.json`, which also has the ones that only
//! the web app makes (Contacts, Follow sessions, the default ontology).

use crate::{
    errors::AtomicResult,
    slot::{slot_id, SlotSeed},
    urls, Value,
};
use serde_json::json;

const ASSIGNEES: &str = "https://atomicdata.dev/task/v1/assignees";
const DUE_DATE: &str = "https://atomicdata.dev/task/v1/due-date";
const BODY: &str = "https://atomicdata.dev/task/v1/body";
const VIEW_KIND: &str = "https://atomicdata.dev/properties/view-kind";
const VIEW_GROUP_BY: &str = "https://atomicdata.dev/properties/view-group-by";
const VIEW_SORT_BY: &str = "https://atomicdata.dev/properties/view-sort-by";
const VIEW_SORT_DESC: &str = "https://atomicdata.dev/properties/view-sort-desc";
const VIEW_FILTERS: &str = "https://atomicdata.dev/properties/view-filters";
const ROW_DEFAULTS: &str = "https://atomicdata.dev/properties/table-row-defaults";

/// A standard location of a drive: a resource without more than a name and a
/// class, that a property of the drive points at.
pub struct Location {
    pub key: &'static str,
    pub name: &'static str,
    pub class: &'static str,
}

pub const TRASH: Location = Location {
    key: "trash",
    name: "Trash",
    class: urls::FOLDER,
};
pub const COMMENTS: Location = Location {
    key: "comments",
    name: "Comments",
    class: urls::FOLDER,
};
pub const AI_CHATS: Location = Location {
    key: "ai-chats",
    name: "AI Chats",
    class: urls::FOLDER,
};
pub const APP_IDENTITIES: Location = Location {
    key: "app-identities",
    name: "App identities",
    class: urls::FOLDER,
};
pub const INBOX: Location = Location {
    key: "inbox",
    name: "Inbox",
    class: "https://atomicdata.dev/classes/Inbox",
};

/// The property of a private drive that names its "AI Chats" folder.
pub const AI_CHATS_FOLDER: &str =
    "https://atomicdata.dev/01jtjxtsa9syxmfca2zx5gcnmj/property/ai-chats-folder";

impl Location {
    pub fn seed(&self, drive: &str) -> AtomicResult<SlotSeed> {
        SlotSeed::new(drive, self.key, self.name, &[self.class], vec![])
    }
}

/// The slots that lists of what is in `drive` leave out. Follow sessions show:
/// a past meeting has no other place to be found.
pub fn hidden_ids(drive: &str) -> Vec<String> {
    [
        TRASH.key,
        COMMENTS.key,
        AI_CHATS.key,
        APP_IDENTITIES.key,
        INBOX.key,
        "contacts",
        "ontology",
    ]
    .iter()
    .filter_map(|key| slot_id(drive, key).ok())
    .collect()
}

/// The location that `pointer` on `drive` names, made on first use. Also gives
/// what was signed for it, for a host that delivers its writes itself.
///
/// What it makes is a slot, so two devices that each make one while offline
/// make the same one. While slots are not made yet
/// ([`crate::slot::minting_enabled`]), and in a drive with an address instead of
/// an Atomic ID, it is an ordinary resource, and a pointer to one that is not
/// here is stale and overwritten. Any other read failure is returned, so a real
/// one is never orphaned by a passing error.
#[cfg(feature = "db")]
pub async fn get_or_create_location(
    store: &crate::Db,
    drive: &str,
    pointer: &str,
    location: &Location,
) -> AtomicResult<(String, Vec<crate::commit::CommitResponse>)> {
    use crate::{commit::Commit, slot, Storelike};

    let slots = slot::is_slot_origin(drive);
    let mint = slots && slot::minting_enabled();
    if !mint {
        let existing = store.get_resource(&drive.into()).await?;
        let existing = existing.get(pointer).map(|v| v.to_string());
        if let Some(existing) = existing.ok().filter(|s| !s.is_empty()) {
            match store.get_resource(&existing.as_str().into()).await {
                Ok(_) => return Ok((existing, vec![])),
                Err(e) if e.is_not_found() => {}
                Err(e) => return Err(e),
            }
        }
    }
    if slots {
        let seed = location.seed(drive)?;
        let done = slot::find_or_make(store, &seed, mint.then_some(pointer), vec![], mint).await?;
        if let Some(id) = done.id {
            return Ok((id, done.commits));
        }
    }

    let mut builder = crate::commit::CommitBuilder::new("placeholder".into());
    builder.set(
        urls::IS_A.into(),
        Value::ResourceArray(vec![location.class.into()]),
    );
    builder.set(urls::NAME.into(), Value::String(location.name.into()));
    builder.set(urls::PARENT.into(), Value::AtomicUrl(drive.into()));
    let commit = Commit::create_did(builder, &store.get_default_agent()?, store).await?;
    let made = commit.subject.to_string();
    let opts = crate::commit::CommitOpts {
        validate_signature: true,
        update_index: true,
        ..crate::commit::CommitOpts::no_validations_no_index()
    };
    let created = store.apply_commit(commit, &opts).await?;
    let mut drive = store.get_resource(&drive.into()).await?;
    drive.set_unsafe(pointer.into(), Value::AtomicUrl(made.as_str().into()))?;
    let pointed = drive.save(store).await?;
    Ok((made, vec![created, pointed]))
}

/// The seeds of a drive's standard task table and of what belongs to it.
pub struct TaskTableSeeds {
    pub table: SlotSeed,
    pub row: SlotSeed,
    /// In the order of their tabs. The first is the default view.
    pub views: Vec<SlotSeed>,
}

/// The view with only the tasks of whoever looks at it. Its filter is a list,
/// which a seed cannot hold: see [`mine_filter`].
pub const MINE: &str = "view/mine";

/// The filter of [`MINE`], an ordinary edit after its seed.
pub fn mine_filter() -> (&'static str, Value) {
    let filter = json!([{ "property": ASSIGNEES, "operator": "eq", "value": "did:ad:agent:me" }]);
    (VIEW_FILTERS, Value::Json(filter))
}

pub fn task_table_seeds(drive: &str) -> AtomicResult<TaskTableSeeds> {
    use crate::urls::TASK_STATUS as STATUS;

    let table = slot_id(drive, "tasks")?;
    let link = |s: &str| Value::AtomicUrl(s.into());
    let view = |key: &str, name: &str, kind: &str, extra: Vec<(&str, Value)>| {
        let mut values = vec![(VIEW_KIND, Value::String(kind.into()))];
        values.extend(extra);
        SlotSeed::new(&table, key, name, &[urls::VIEW], values)
    };
    let views = vec![
        view(
            "view/board",
            "Board",
            "kanban",
            vec![(VIEW_GROUP_BY, link(STATUS))],
        )?,
        view(MINE, "Assigned to me", "table", vec![])?,
        view(
            "view/schedule",
            "Schedule",
            "calendar",
            vec![(VIEW_GROUP_BY, link(DUE_DATE))],
        )?,
        view(
            "view/all",
            "All tasks",
            "table",
            vec![
                (VIEW_SORT_BY, link(DUE_DATE)),
                (VIEW_SORT_DESC, Value::Boolean(false)),
            ],
        )?,
    ];
    let tag = |name: &str| format!("https://atomicdata.dev/task/v1/{name}");
    let states = ["todo", "doing", "blocked", "done"].map(tag);
    let columns = [urls::NAME, STATUS, DUE_DATE, ASSIGNEES, BODY];
    let row = SlotSeed::new(
        &table,
        "row",
        "Task",
        &[urls::CLASS],
        vec![
            (urls::SHORTNAME, Value::Slug("task".into())),
            (
                urls::DESCRIPTION,
                Value::Markdown("Represents a row in the Tasks table".into()),
            ),
            (
                urls::RECOMMENDS,
                Value::ResourceArray(columns.map(Into::into).to_vec()),
            ),
            (
                urls::CONSTRAINTS,
                Value::Json(json!({ STATUS: { "enum": states, "maxItems": 1 } })),
            ),
        ],
    )?;
    let ids = views
        .iter()
        .map(SlotSeed::id)
        .collect::<AtomicResult<Vec<_>>>()?;
    let table = SlotSeed::new(
        drive,
        "tasks",
        "Tasks",
        &[urls::TABLE],
        vec![
            (urls::CLASSTYPE_PROP, link(&row.id()?)),
            (ROW_DEFAULTS, Value::Json(json!({ STATUS: [tag("todo")] }))),
            (urls::TABLE_DEFAULT_VIEW, link(&ids[0])),
            (
                urls::TABLE_VIEWS,
                Value::ResourceArray(ids.into_iter().map(Into::into).collect()),
            ),
        ],
    )?;
    Ok(TaskTableSeeds { table, row, views })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value as Json;

    /// `browser/lib/src/standard-slots.ts` is held to the same file. Never
    /// change what is in it for a released key: devices would disagree.
    #[test]
    fn has_the_keys_and_start_contents_that_every_device_agrees_on() {
        let fixture: Json =
            serde_json::from_str(include_str!("../tests/fixtures/standard-slots.json")).unwrap();
        let drive = fixture["drive"].as_str().unwrap();
        let tasks = task_table_seeds(drive).unwrap();
        let locations = [TRASH, COMMENTS, AI_CHATS, APP_IDENTITIES, INBOX];
        let mut ours: Vec<SlotSeed> = locations
            .iter()
            .map(|location| location.seed(drive).unwrap())
            .collect();
        ours.extend([tasks.table, tasks.row]);
        ours.extend(tasks.views);

        let theirs = fixture["slots"].as_array().unwrap();
        let only_web = ["contacts", "ontology", "follow-sessions"];
        assert_eq!(theirs.len(), ours.len() + only_web.len());
        for seed in &ours {
            let wanted = theirs.iter().find(|s| s["key"] == seed.key()).unwrap();
            assert_eq!(wanted["canonical"], seed.canonical().unwrap());
            assert_eq!(wanted["id"], seed.id().unwrap());
            assert_eq!(wanted["peer"], seed.peer_id().unwrap().to_string());
        }
        for id in hidden_ids(drive) {
            assert!(theirs.iter().any(|s| s["id"] == id), "{id}");
        }
    }
}
