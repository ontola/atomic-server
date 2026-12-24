//! The practice tasks of a new account: checklist items of the Welcome drive's
//! document. Older accounts have them as rows of a Tasks table in that drive,
//! or of the Getting started board in the personal drive. The web
//! creates them (`browser/data-browser/src/helpers/tasks/onboardingBoard.ts`,
//! also in the app's embedded page); here the steps that happened in the app
//! are checked off, by the rules of `src/hooks/useOnboardingProgress.ts`.

use super::{
    lists::{drive_app_class, hidden_from_children, is_loose_contact, private_drive_list},
    rows::AI_CHAT,
    tasks::{
        held, is_assigned_to, only_me, same, set_done, text, Clock, COMPLETED_AT,
        TIME_TABLE_LOCAL_ID,
    },
    LocalWritePusher,
};
use crate::{
    errors::AtomicResult, identifiers::canonicalize_scheme, runtime::AtomicNode, storelike::Query,
    urls, Db, Resource, Storelike, Subject,
};

/// `ONBOARDING_BOARD_ID` and `WELCOME_TASKS_ID` in
/// `browser/table-page/src/TablePage/newTask.ts`.
pub(super) const BOARD_ID: &str = "atomic.onboarding.v1";
const WELCOME_TASKS_ID: &str = "atomic.welcome.tasks.v1";
const WELCOME_DRIVE: &str = "https://atomicdata.dev/preferences/v1/welcome-drive";
/// `contacts.properties.invitedTo`.
const INVITED_TO: &str = "https://atomicdata.dev/properties/invitedTo";
/// What the Welcome template puts in its drive: a document
/// (`WELCOME_PART_COUNT`), before that also a canvas and the Tasks table
/// (`WELCOME_WITH_TABLE_PART_COUNT`).
const WELCOME_PARTS: usize = 1;
const WELCOME_WITH_TABLE_PARTS: usize = 3;
/// The name an app gives an identity made without asking for one.
const PLACEHOLDER_NAME: &str = "Me";
/// `welcomeDriveTitle()` in every language of the web app.
const WELCOME_TITLES: [&str; 6] = [
    "Welcome to Atomic",
    "Welkom bij Atomic",
    "Willkommen bei Atomic",
    "Bienvenue dans Atomic",
    "Te damos la bienvenida a Atomic",
    "Selamat datang di Atomic",
];
const CHILDREN_LIMIT: usize = 200;

/// The step a row practices: what follows `atomic.onboarding.v1:` in its
/// `localId` (`onboardingTaskId`).
pub fn step_of(task: &Resource) -> Option<String> {
    text(task, urls::LOCAL_ID)
        .strip_prefix(BOARD_ID)?
        .strip_prefix(':')
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

/// `isDefaultDriveName`: a drive keeps its first name until someone gives it
/// one of their own.
fn is_default_drive_name(name: &str) -> bool {
    let numbered = name.strip_prefix("My drive").is_some_and(|rest| {
        rest.is_empty()
            || rest
                .strip_prefix(' ')
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    });
    name.is_empty() || WELCOME_TITLES.contains(&name) || numbered || name.ends_with("'s Drive")
}

struct Board {
    /// What the tasks are in: a table, or the Welcome drive's document.
    table: Resource,
    drive: Resource,
    welcome: bool,
}

impl Board {
    /// Whether the tasks are the rows of the Welcome drive's own table.
    fn welcome_table(&self) -> bool {
        self.welcome && self.table.has_class(urls::TABLE)
    }
}

/// The board, wherever it is (`findOnboardingBoard`). An error when the
/// personal drive is not on this device yet: it may well have one.
async fn find_board(store: &Db) -> AtomicResult<Option<Board>> {
    let home = held(store, &store.private_drive_subject()?)
        .await?
        .ok_or("The personal drive is not on this device yet.")?;
    if let Some(table) = table_named(store, &home, BOARD_ID).await? {
        return Ok(Some(Board {
            table,
            drive: home,
            welcome: false,
        }));
    }
    let Some(drive) = held(store, &text(&home, WELCOME_DRIVE)).await? else {
        return Ok(None);
    };
    Ok(table_named(store, &drive, WELCOME_TASKS_ID)
        .await?
        .map(|table| Board {
            table,
            drive,
            welcome: true,
        }))
}

async fn table_named(store: &Db, drive: &Resource, id: &str) -> AtomicResult<Option<Resource>> {
    let drive = drive.get_subject().to_string();
    let mut query = Query::new_prop_val(urls::LOCAL_ID, id);
    query.drive = Some(Subject::from(drive.as_str()));
    query.include_nested = false;
    query.exclude_trashed = true;
    for subject in store.query(&query).await?.subjects {
        if let Some(table) = held(store, subject.as_str()).await? {
            let holds_tasks = table.has_class(urls::TABLE)
                || (id == WELCOME_TASKS_ID && table.has_class(urls::DOCUMENT_V2));
            if holds_tasks && same(&text(&table, urls::PARENT), &drive) {
                return Ok(Some(table));
            }
        }
    }
    Ok(None)
}

/// Whether this person has the practice tasks already, finished or not, so an
/// app does not offer them again. An error while that cannot be known: the
/// personal drive is not on this device yet.
pub async fn has_onboarding_board(store: &Db) -> AtomicResult<bool> {
    Ok(find_board(store).await?.is_some())
}

/// The children of `parent` this device holds, except trashed ones.
async fn children(store: &Db, parent: &Resource, drive: &Resource) -> AtomicResult<Vec<Resource>> {
    let mut query = Query::new_prop_val(urls::PARENT, parent.get_subject().as_str());
    query.drive = Some(Subject::from(drive.get_subject().as_str()));
    query.limit = Some(CHILDREN_LIMIT);
    query.include_nested = false;
    query.exclude_trashed = true;
    let mut out = Vec::new();
    for subject in store.query(&query).await?.subjects {
        out.extend(held(store, subject.as_str()).await?);
    }
    Ok(out)
}

/// The still open rows that may be checked off for `me`, with their step.
/// None when the board or its drive is shared: nothing is written there.
async fn open_steps(store: &Db, board: &Board, me: &str) -> AtomicResult<Vec<(String, String)>> {
    let private = only_me(&board.table, me)
        && only_me(&board.drive, me)
        && text(&board.drive, urls::PARENT).is_empty();
    if !private {
        return Ok(Vec::new());
    }
    Ok(children(store, &board.table, &board.drive)
        .await?
        .into_iter()
        .filter(|row| only_me(row, me) && is_assigned_to(row, me) && row.get(COMPLETED_AT).is_err())
        .filter_map(|row| Some((step_of(&row)?, row.get_subject().to_string())))
        .collect())
}

/// Checks off the practice tasks whose step happened, and returns whether any
/// was. A step that leaves no trace in the store (installing, editing the
/// Welcome document, saving to an account) stays for whoever sees it happen,
/// and the last one is the person's own to check. Cheap once nothing is open.
pub async fn sync_onboarding(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    clock: Clock,
) -> AtomicResult<bool> {
    let store = node.db();
    let me = store.get_default_agent()?.subject.to_string();
    let Some(board) = find_board(store).await? else {
        return Ok(false);
    };
    let mut open = open_steps(store, &board, &me).await?;
    open.retain(|(step, _)| {
        matches!(
            step.as_str(),
            "profile" | "name" | "create" | "invite" | "table" | "form" | "ai" | "app" | "message"
        )
    });
    if open.is_empty() {
        return Ok(false);
    }
    let made = made_in(store, &board).await?;
    let mut changed = false;
    for (step, row) in open {
        if happened(store, &board, &made, &me, &step).await? {
            changed |= set_done(node, pusher, &row, true, clock).await?;
        }
    }
    Ok(changed)
}

/// Checks off the timer task when `task` is it: its timer was paused.
pub(super) async fn timer_paused(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    task: &str,
    clock: Clock,
) -> AtomicResult<bool> {
    let store = node.db();
    let is_timer = held(store, task)
        .await?
        .is_some_and(|t| step_of(&t).as_deref() == Some("timer"));
    if !is_timer {
        return Ok(false);
    }
    let me = store.get_default_agent()?.subject.to_string();
    let Some(board) = find_board(store).await? else {
        return Ok(false);
    };
    let open = open_steps(store, &board, &me).await?;
    match open
        .iter()
        .find(|(step, row)| step == "timer" && same(row, task))
    {
        Some((_, row)) => set_done(node, pusher, row, true, clock).await,
        None => Ok(false),
    }
}

/// What the person sees in the board's drive, without the practice table of a
/// personal board and the Task time table.
async fn made_in(store: &Db, board: &Board) -> AtomicResult<Vec<Resource>> {
    let hidden = hidden_from_children(&board.drive);
    let table = board.table.get_subject().to_string();
    let mut made = children(store, &board.drive, &board.drive).await?;
    made.retain(|child| {
        let subject = child.get_subject().to_string();
        !(hidden.contains(&canonicalize_scheme(&subject))
            || child.has_class(AI_CHAT)
            || is_loose_contact(&board.drive, child)
            || (!board.welcome && same(&subject, &table))
            || text(child, urls::LOCAL_ID).starts_with(TIME_TABLE_LOCAL_ID))
    });
    Ok(made)
}

async fn happened(
    store: &Db,
    board: &Board,
    made: &[Resource],
    me: &str,
    step: &str,
) -> AtomicResult<bool> {
    let count = |class: &str| made.iter().filter(|c| c.has_class(class)).count();
    let drive = board.drive.get_subject().as_str();
    let any = |mut query: Query| async move {
        query.limit = Some(1);
        query.include_nested = false;
        query.exclude_trashed = true;
        AtomicResult::Ok(!store.query(&query).await?.subjects.is_empty())
    };
    Ok(match step {
        "profile" => {
            let name = held(store, me)
                .await?
                .map(|agent| text(&agent, urls::NAME))
                .unwrap_or_default();
            !name.trim().is_empty() && name.trim() != PLACEHOLDER_NAME
        }
        "name" => board.welcome && !is_default_drive_name(&text(&board.drive, urls::NAME)),
        "create" if board.welcome_table() => made.len() > WELCOME_WITH_TABLE_PARTS,
        "create" => board.welcome && made.len() > WELCOME_PARTS,
        // An older Welcome drive came with one table.
        "table" => count(urls::TABLE) > usize::from(board.welcome_table()),
        "form" => count(urls::FORM) > 0,
        "invite" => any(Query::new_prop_val(INVITED_TO, drive)).await?,
        "ai" => {
            let mut query = Query::new_class(AI_CHAT);
            query.drive = Some(Subject::from(store.private_drive_subject()?));
            any(query).await?
        }
        "app" => match drive_app_class(store, drive).await {
            Some(class) => any(Query::new_class(&class)).await?,
            None => false,
        },
        "message" => !private_drive_list(store, urls::CONVERSATIONS)
            .await?
            .is_empty(),
        _ => false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{
        tasks::{is_done, my_tasks, pause_task_timer, start_task_timer, ASSIGNEES, STATUS, TODO},
        test_support::{at, Device},
        NoPush,
    };
    use crate::Value;

    fn me(d: &Device) -> String {
        d.store.get_default_agent().unwrap().subject.to_string()
    }

    async fn make(d: &Device, class: &str, parent: &str, name: &str) -> String {
        d.store
            .create_resource(class, parent, name, None)
            .await
            .unwrap()
    }

    async fn set(d: &Device, subject: &str, property: &str, value: Value) {
        let mut r = d.store.get_resource(&subject.into()).await.unwrap();
        r.set_unsafe(property.into(), value).unwrap();
        d.node.save_locally(&mut r).await.unwrap();
    }

    async fn table(d: &Device, drive: &str, id: &str) -> String {
        let props = vec![
            (urls::LOCAL_ID, Value::String(id.into())),
            (urls::CLASSTYPE_PROP, Value::AtomicUrl(urls::FOLDER.into())),
        ];
        d.store
            .create_resource(urls::TABLE, drive, "Getting started", Some(props))
            .await
            .unwrap()
    }

    async fn row(d: &Device, table: &str, step: &str) -> String {
        let list = |s: &str| Value::ResourceArray(vec![s.into()]);
        let props = vec![
            (urls::LOCAL_ID, Value::String(format!("{BOARD_ID}:{step}"))),
            (ASSIGNEES, list(&me(d))),
            (STATUS, list(TODO)),
        ];
        d.store
            .create_resource(urls::DOCUMENT_V2, table, step, Some(props))
            .await
            .unwrap()
    }

    async fn done(d: &Device, subject: &str) -> bool {
        is_done(&d.store.get_resource(&subject.into()).await.unwrap(), at(0))
    }

    async fn sync(d: &Device) -> bool {
        sync_onboarding(&d.node, &NoPush, at(5_000)).await.unwrap()
    }

    #[tokio::test]
    async fn a_personal_board_is_found_and_its_rows_name_their_step() {
        let d = Device::new().await;
        assert!(!has_onboarding_board(&d.store).await.unwrap());
        let board = table(&d, &d.drive, BOARD_ID).await;
        assert!(has_onboarding_board(&d.store).await.unwrap());

        row(&d, &board, "profile").await;
        let list = my_tasks(&d.store, &me(&d), at(0)).await.unwrap();
        assert_eq!(list[0]["onboarding"], "profile");
        assert_eq!(list[0]["open"], board);
        let plain = make(&d, urls::DOCUMENT_V2, &d.drive, "Plain").await;
        set(
            &d,
            &plain,
            ASSIGNEES,
            Value::ResourceArray(vec![me(&d).into()]),
        )
        .await;
        let list = my_tasks(&d.store, &me(&d), at(0)).await.unwrap();
        let plain = list.iter().find(|t| t["title"] == "Plain").unwrap();
        assert!(plain["onboarding"].is_null());
    }

    #[tokio::test]
    async fn steps_are_checked_off_once_they_happened() {
        let d = Device::new().await;
        set(&d, &me(&d), urls::NAME, Value::String("Me".into())).await;
        let board = table(&d, &d.drive, BOARD_ID).await;
        table(&d, &d.drive, &format!("{TIME_TABLE_LOCAL_ID}abc")).await;
        let mut rows = std::collections::HashMap::new();
        for step in ["profile", "table", "form", "message", "ai", "finish"] {
            rows.insert(step, row(&d, &board, step).await);
        }
        // Nothing yet: a placeholder name, and the app's own two tables.
        assert!(!sync(&d).await);

        set(&d, &me(&d), urls::NAME, Value::String("Anna".into())).await;
        make(&d, urls::TABLE, &d.drive, "Groceries").await;
        make(&d, urls::FORM, &d.drive, "Sign up").await;
        assert!(sync(&d).await);
        for (step, subject) in &rows {
            let expected = ["profile", "table", "form"].contains(step);
            assert_eq!(done(&d, subject).await, expected, "{step}");
        }

        d.new_chat("Ideas").await;
        let list = Value::ResourceArray(vec!["https://example.test/chat".into()]);
        set(&d, &d.drive, urls::CONVERSATIONS, list).await;
        assert!(sync(&d).await);
        assert!(done(&d, &rows["ai"]).await && done(&d, &rows["message"]).await);
        // The last one is the person's own.
        assert!(!done(&d, &rows["finish"]).await);
        assert!(!sync(&d).await);
    }

    #[tokio::test]
    async fn the_welcome_drive_counts_only_what_its_template_did_not_make() {
        let d = Device::new().await;
        let welcome = d.store.create_drive("Welkom bij Atomic").await.unwrap();
        // The web makes this drive private; `create_drive` lets anyone read.
        let mine = Value::ResourceArray(vec![me(&d).into()]);
        set(&d, &welcome, urls::READ, mine).await;
        set(
            &d,
            &d.drive,
            WELCOME_DRIVE,
            Value::AtomicUrl(welcome.as_str().into()),
        )
        .await;
        let board = table(&d, &welcome, WELCOME_TASKS_ID).await;
        make(&d, urls::DOCUMENT_V2, &welcome, "Start here").await;
        make(&d, urls::FOLDER, &welcome, "Sketch").await;
        assert!(has_onboarding_board(&d.store).await.unwrap());
        let name = row(&d, &board, "name").await;
        let create = row(&d, &board, "create").await;
        let first_table = row(&d, &board, "table").await;
        assert!(!sync(&d).await);

        make(&d, urls::TABLE, &welcome, "Mine").await;
        set(&d, &welcome, urls::NAME, Value::String("Studio".into())).await;
        assert!(sync(&d).await);
        for subject in [&name, &create, &first_table] {
            assert!(done(&d, subject).await);
        }
    }

    #[tokio::test]
    async fn a_shared_board_or_someone_elses_row_is_left_alone() {
        let d = Device::new().await;
        set(&d, &me(&d), urls::NAME, Value::String("Anna".into())).await;
        let board = table(&d, &d.drive, BOARD_ID).await;
        let profile = row(&d, &board, "profile").await;
        let other = Value::ResourceArray(vec!["did:ad:agent:other".into()]);
        set(&d, &profile, ASSIGNEES, other.clone()).await;
        assert!(!sync(&d).await);

        let mine = Value::ResourceArray(vec![me(&d).into()]);
        set(&d, &profile, ASSIGNEES, mine).await;
        set(&d, &board, urls::READ, other).await;
        assert!(!sync(&d).await);
        assert!(!done(&d, &profile).await);
        // Still there, so not offered again.
        assert!(has_onboarding_board(&d.store).await.unwrap());
    }

    #[tokio::test]
    async fn the_welcome_document_holds_the_tasks_of_a_new_account() {
        let d = Device::new().await;
        let welcome = d.store.create_drive("Welkom bij Atomic").await.unwrap();
        let mine = Value::ResourceArray(vec![me(&d).into()]);
        set(&d, &welcome, urls::READ, mine).await;
        let welcome_drive = Value::AtomicUrl(welcome.as_str().into());
        set(&d, &d.drive, WELCOME_DRIVE, welcome_drive).await;
        let doc = make(&d, urls::DOCUMENT_V2, &welcome, "Begin hier").await;
        // Only the marked document counts.
        assert!(!has_onboarding_board(&d.store).await.unwrap());
        set(
            &d,
            &doc,
            urls::LOCAL_ID,
            Value::String(WELCOME_TASKS_ID.into()),
        )
        .await;
        assert!(has_onboarding_board(&d.store).await.unwrap());

        let mut rows = std::collections::HashMap::new();
        for step in ["name", "create", "table", "finish"] {
            let task = row(&d, &doc, step).await;
            set(
                &d,
                &task,
                urls::ABOUT,
                Value::AtomicUrl(doc.as_str().into()),
            )
            .await;
            rows.insert(step, task);
        }
        let list = my_tasks(&d.store, &me(&d), at(0)).await.unwrap();
        assert!(list.iter().all(|t| t["open"] == doc));
        assert!(!sync(&d).await);

        // No table came with it, so the first one is the person's own.
        make(&d, urls::TABLE, &welcome, "Mine").await;
        assert!(sync(&d).await);
        for (step, task) in &rows {
            let expected = ["create", "table"].contains(step);
            assert_eq!(done(&d, task).await, expected, "{step}");
        }

        // Shared: nothing is written there any more.
        set(&d, &welcome, urls::NAME, Value::String("Studio".into())).await;
        let other = Value::ResourceArray(vec!["did:ad:agent:other".into()]);
        set(&d, &doc, urls::READ, other).await;
        assert!(!sync(&d).await);
    }

    #[tokio::test]
    async fn a_reopened_task_stays_open_until_its_stamp_is_gone() {
        let d = Device::new().await;
        set(&d, &me(&d), urls::NAME, Value::String("Anna".into())).await;
        let board = table(&d, &d.drive, BOARD_ID).await;
        let profile = row(&d, &board, "profile").await;
        set(&d, &profile, COMPLETED_AT, Value::Timestamp(1)).await;
        assert!(!sync(&d).await);
        assert!(!done(&d, &profile).await);
    }

    #[tokio::test]
    async fn pausing_the_timer_task_finishes_it_and_no_other() {
        let d = Device::new().await;
        let board = table(&d, &d.drive, BOARD_ID).await;
        let hours = table(&d, &d.drive, &format!("{TIME_TABLE_LOCAL_ID}abc")).await;
        let class = Value::AtomicUrl(urls::FOLDER.into());
        set(&d, &hours, urls::CLASSTYPE_PROP, class).await;
        let timer = row(&d, &board, "timer").await;
        let form = row(&d, &board, "form").await;

        for (task, start) in [(&form, 1_000), (&timer, 3_000)] {
            start_task_timer(&d.node, &NoPush, task, at(start))
                .await
                .unwrap();
            let paused = pause_task_timer(&d.node, &NoPush, at(start + 1_000))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(paused["paused"], true);
            assert_eq!(paused["done"], task == &timer);
            assert_eq!(done(&d, task).await, task == &timer);
        }
    }

    #[test]
    fn default_drive_names_are_the_webs() {
        for name in [
            "",
            "My drive",
            "My drive 2",
            "Anna's Drive",
            "Welkom bij Atomic",
        ] {
            assert!(is_default_drive_name(name), "{name}");
        }
        assert!(!is_default_drive_name("My drive to work"));

        let locales = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../browser/resource-ui/src/locales"
        );
        // Not there when the crate is tested on its own.
        for file in std::fs::read_dir(locales).into_iter().flatten().flatten() {
            if file.path().extension().is_none_or(|e| e != "po") {
                continue;
            }
            let po = std::fs::read_to_string(file.path()).unwrap();
            let title = po
                .split("\nmsgid \"Welcome to Atomic\"\nmsgstr \"")
                .nth(1)
                .and_then(|rest| rest.split('"').next())
                .unwrap_or_else(|| panic!("no title in {:?}", file.path()));
            assert!(WELCOME_TITLES.contains(&title), "{title}");
        }
    }
}
