//! The assistant and home screens: AI chats, conversations, the home lists and
//! search, as JSON for the Dart side.
//!
//! The logic is `atomic_lib::host` (lists, chats, conversations, recents);
//! the methods of [`AtomicStore`] bind it to a store handle (its recents
//! index, caches, agent and sync session) and push what they write like every
//! other local write. The free functions are the same calls on the default
//! store, which `open_db` opened, under the Dart-facing names the app uses.

#[cfg(test)]
mod tests;

use super::error::AtomicError;
use super::resources::AtomicStore;
use super::simple::state::default_store;
use super::simple::ws_sync::SyncSession;
use crate::host::ShortWaitPusher;
use crate::readable::Readable;
use atomic_lib::host::news::Sources;
use atomic_lib::host::{blocked, chats, lists, notifications, onboarding, shell, tasks, Lookup};
use flutter_rust_bridge::frb;
use std::sync::Arc;

#[cfg(test)]
use super::simple::state::{db, node};
#[cfg(test)]
use crate::host::recents;

fn store() -> Result<&'static AtomicStore, String> {
    default_store()
}

fn msg(e: AtomicError) -> String {
    e.message
}

/// Now, and the calendar days of this device's time zone.
fn local_clock() -> tasks::Clock {
    use chrono::{Local, NaiveDate, TimeZone};

    tasks::Clock {
        now: super::simple::state::now_ms(),
        local_day: |ms| {
            let local = Local
                .timestamp_millis_opt(ms)
                .single()
                .map(|at| at.date_naive())
                .unwrap_or_default();
            (local - NaiveDate::default()).num_days()
        },
    }
}

/// A value as the JSON string the Dart side reads.
fn json<T: serde::Serialize>(value: &T) -> Result<String, AtomicError> {
    serde_json::to_string(value).map_err(|e| AtomicError::invalid(e.to_string()))
}

/// List rows as [`json`], with what a list shows of the tasks among them.
async fn rows_json(
    store: &AtomicStore,
    mut rows: Vec<serde_json::Value>,
) -> Result<String, AtomicError> {
    tasks::add_task_details(&store.db, &store.profiles, &mut rows, local_clock()).await;
    json(&rows)
}

/// One line of the activity feed.
pub struct ActivityEntry {
    pub subject: String,
    pub drive: String,
    /// `created`, `changed` or `deleted`.
    pub kind: String,
    /// Unix ms.
    pub at: i64,
    /// Display name of the agent that did it; `None` when the store does not
    /// know who, or does not have that agent's resource.
    pub actor: Option<String>,
    pub name: String,
    pub class_name: String,
    /// Subject of the resource's class (what a native view is keyed by).
    pub class_url: String,
    /// JSON `{emoji?, icon_file?, image_url?, actor: {subject, name?, emoji?,
    /// icon_file?, image_url?}, drive: {subject, name?, emoji?, icon_file?,
    /// image_url?}}`: the resource's own picture, the agent's and the
    /// drive's, as the other rows carry theirs.
    pub pictures: String,
}

fn activity_entry(a: lists::ActivityRow) -> ActivityEntry {
    let mut pictures = a.picture.clone();
    pictures.insert("actor".into(), a.actor_picture.clone());
    pictures.insert("drive".into(), a.drive_picture.clone());
    ActivityEntry {
        subject: a.subject,
        drive: a.drive,
        kind: a.kind.as_str().to_string(),
        at: a.at,
        actor: Some(a.actor),
        name: a.name,
        class_name: a.class_name,
        class_url: a.class_url,
        pictures: serde_json::Value::Object(pictures).to_string(),
    }
}

/// How many chats are looked at a time to fill a page.
const SCAN: usize = 50;

impl AtomicStore {
    /// The emojis of `subjects` as JSON `{subject: emoji}`, only for those that
    /// have one. For rows that do not carry their icon themselves (the activity
    /// feed), read from the stored propvals like the other rows.
    pub async fn resource_icons(&self, subjects: Vec<String>) -> Result<String, AtomicError> {
        json(&lists::resource_icons(&self.db, subjects).await)
    }

    /// `limit` AI chats of the person (all drives) after the `offset` newest
    /// ones, newest activity first, as JSON `[{subject, name, last_activity}]`
    /// (`last_activity` in ms, 0 when empty). A page shorter than `limit` is the
    /// last. Read from the recents index, not rebuilt from the chats' pages.
    pub async fn list_ai_chats(&self, limit: u32, offset: u32) -> Result<String, AtomicError> {
        let (limit, mut skip) = (limit as usize, offset as usize);
        let readable = Readable::new(&self.db);
        let mut list = Vec::new();
        let mut from = 0;
        while list.len() < limit {
            let page = lists::list_ai_chats_page(&self.db, &self.recents, from, SCAN)
                .await
                .map_err(AtomicError::from)?;
            from += page.len();
            let last = page.len() < SCAN;
            for chat in page {
                if list.len() == limit {
                    break;
                }
                if !readable
                    .has(chat["subject"].as_str().unwrap_or_default())
                    .await
                {
                    continue;
                }
                if skip > 0 {
                    skip -= 1;
                } else {
                    list.push(chat);
                }
            }
            if last {
                break;
            }
        }
        json(&list)
    }

    /// The newest `limit` entries after `before` that the person may see.
    async fn activity_rows(
        &self,
        mut before: Option<(i64, String)>,
        limit: usize,
        include_own: bool,
    ) -> Vec<ActivityEntry> {
        let readable = Readable::new(&self.db);
        let mut out = Vec::new();
        loop {
            let page = lists::list_activity_page(
                &self.db,
                &self.recents,
                &self.profiles,
                before.as_ref().map(|(at, s)| (*at, s.as_str())),
                limit,
                include_own,
            )
            .await;
            let last = page.len() < limit;
            before = page.last().map(|row| (row.at, row.subject.clone()));
            for row in page {
                if out.len() < limit && readable.has_event(&row.subject, &row.drive).await {
                    out.push(activity_entry(row));
                }
            }
            if last || out.len() >= limit {
                return out;
            }
        }
    }

    /// The notifications in the Inbox of the person's private drive (what the web
    /// app recorded there), newest first, one per source, as JSON `[{subject,
    /// title, body, about, kind, actor, source, occurred_at, read}]`. Read from the
    /// local store; empty when there is no Inbox on this device.
    pub async fn list_notifications(&self, limit: u32) -> Result<String, AtomicError> {
        json(
            &notifications::list_notifications(&self.db, limit as usize)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// Mark a notification read (`readAt`, as the web app does), and the other
    /// copies of the same event in the Inbox. Synced like any other edit.
    pub async fn mark_notification_read(&self, subject: String) -> Result<(), AtomicError> {
        notifications::mark_notification_read(
            &self.node(),
            self.pusher().as_ref(),
            &subject,
            super::simple::state::now_ms(),
        )
        .await
        .map(|_| ())
        .map_err(AtomicError::from)
    }

    /// The person opens a notification: it is read
    /// ([`Self::mark_notification_read`]), and what it says was shared with them
    /// goes on their lists, as an invite they accept does. Not when it cannot be
    /// read (any more). Also for one that was read before.
    pub async fn open_notification(&self, subject: String) -> Result<(), AtomicError> {
        use atomic_lib::Storelike;

        self.mark_notification_read(subject.clone()).await?;
        let Some(target) = notifications::shared_by(&self.db, &subject).await else {
            return Ok(());
        };
        // Tapping a system notification can be what starts the app.
        let mut waits = 0;
        while self.sync.origin().is_none() && waits < 20 {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            waits += 1;
        }
        match self.sync.fetch_missing(&self.db, &target, None).await {
            Lookup::NotFound | Lookup::Refused | Lookup::Deleted => return Ok(()),
            // Offline, what this device holds counts.
            _ if !self.db.has_stored_resource(&target.as_str().into()) => return Ok(()),
            _ => {}
        }
        self.list_shared(&target).await?;
        // The rest of it, now rather than at the next start.
        if let Err(e) = self.sync.follow_and_catch_up(&self.db, &target).await {
            tracing::debug!("[shared] {target} is not followed yet: {e}");
        }
        Ok(())
    }

    /// Puts what was shared with the person on their lists.
    #[frb(ignore)]
    pub(crate) async fn list_shared(&self, target: &str) -> Result<(), AtomicError> {
        // Finding a server or another device can take half a minute. The list is
        // stored and queued by then, and nobody has to wait for that.
        lists::list_shared(&self.node(), &ShortWaitPusher(self.pusher()), target)
            .await
            .map_err(AtomicError::from)
    }

    /// What is new for the person since they were last told, for system
    /// notifications: `atomic_lib::host::news::News::list`, as JSON. Hand its
    /// `token` to [`Self::acknowledge_news`] once shown.
    pub async fn list_news(&self) -> Result<String, AtomicError> {
        json(
            &self
                .news
                .list(self.news_sources(&self.node(), &ShortWaitPusher(self.pusher())), local_clock())
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// The news of `token` was shown; it is not told again.
    pub async fn acknowledge_news(&self, token: u32) -> Result<(), AtomicError> {
        self.news.acknowledge(&self.db, token.into()).map_err(AtomicError::from)
    }

    /// Everything on this device counts as told: the person has the app open.
    pub async fn skip_news(&self) -> Result<(), AtomicError> {
        self.news
            .skip(self.news_sources(&self.node(), &ShortWaitPusher(self.pusher())), local_clock())
            .await
            .map_err(AtomicError::from)
    }

    /// What a look for news reads. It puts comments addressed to the person in
    /// their Inbox, like an open web app.
    #[frb(ignore)]
    fn news_sources<'a>(
        &'a self,
        node: &'a atomic_lib::runtime::AtomicNode,
        pusher: &'a ShortWaitPusher,
    ) -> Sources<'a> {
        Sources {
            node,
            pusher,
            conversations: &self.conversations,
            chat_rooms: &self.chat_rooms,
            profiles: &self.profiles,
        }
    }

    /// My tasks: the open resources whose `task/v1/assignees` name this
    /// device's agent, in every drive on this device, by due date (none last)
    /// then oldest first, as the web app's My tasks lists them. JSON
    /// `[{subject, title, class_name, class_url, status, due, repeat,
    /// created_at, open, drive, drive_name, parent_name, subtasks, emoji?,
    /// icon_file?, image_url?}]`, with `subtasks` as `[{subject, title, done}]`.
    /// Empty without an agent.
    pub async fn list_my_tasks(&self) -> Result<String, AtomicError> {
        use atomic_lib::Storelike;
        let Ok(agent) = self.db.get_default_agent() else {
            return Ok("[]".into());
        };
        json(
            &tasks::my_tasks(&self.db, &agent.subject.to_string(), local_clock())
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// Marks a resource done (task status Done, `completed-at` stamped) or open
    /// again, as the web app does. Synced like any other edit.
    pub async fn set_task_done(&self, subject: String, done: bool) -> Result<(), AtomicError> {
        tasks::set_done(
            &self.node(),
            self.pusher().as_ref(),
            &subject,
            done,
            local_clock(),
        )
        .await
        .map(|_| ())
        .map_err(AtomicError::from)
    }

    /// Adds a subtask named `title` at the end of the task `parent` and returns
    /// its subject. Synced like any other edit.
    pub async fn add_subtask(&self, parent: String, title: String) -> Result<String, AtomicError> {
        tasks::add_subtask(
            &self.node(),
            self.pusher().as_ref(),
            &parent,
            &title,
            local_clock(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Marks a task done for a tap at `at` (ms) on a watch. `id` names the tap,
    /// so it counts once. False when there was nothing to write.
    pub async fn check_off_task(
        &self,
        subject: String,
        id: String,
        at: i64,
    ) -> Result<bool, AtomicError> {
        tasks::check_off(
            &self.node(),
            &ShortWaitPusher(self.pusher()),
            &subject,
            &id,
            at,
            local_clock(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Opens a task again for a tap at `at` (ms) on a watch. False, and nothing
    /// written, when it is open or was done after that.
    pub async fn reopen_task(&self, subject: String, at: i64) -> Result<bool, AtomicError> {
        tasks::reopen(
            &self.node(),
            &ShortWaitPusher(self.pusher()),
            &subject,
            at,
            local_clock(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Adds a task that was said on a watch at `at` (ms) to the person's own
    /// drive. `id` names it, so it is added once. False when it was there
    /// already, an error when it can't be added yet.
    pub async fn add_task(&self, text: String, id: String, at: i64) -> Result<bool, AtomicError> {
        tasks::add_task(
            &self.node(),
            &ShortWaitPusher(self.pusher()),
            &text,
            &id,
            at,
            local_clock(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Gives the task that `add_task` made of `text` a better `title`, a `due`
    /// date and a `repeat` interval ("" is none). False and nothing written when
    /// someone changed the task since.
    pub async fn refine_task(
        &self,
        text: String,
        id: String,
        title: String,
        due: String,
        repeat: String,
    ) -> Result<bool, AtomicError> {
        let to = tasks::Refinement {
            title: &title,
            due: &due,
            repeat: &repeat,
        };
        tasks::refine_task(
            &self.node(),
            &ShortWaitPusher(self.pusher()),
            &text,
            &id,
            to,
            local_clock(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Leaves out the period of a repeating task that `at` (ms) is in. `id`
    /// names the tap, so it counts once. False when there was nothing to write.
    pub async fn skip_task(
        &self,
        subject: String,
        id: String,
        at: i64,
    ) -> Result<bool, AtomicError> {
        tasks::skip(
            &self.node(),
            &ShortWaitPusher(self.pusher()),
            &subject,
            &id,
            at,
            local_clock(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Takes back the skip `id`. False when there is none.
    pub async fn undo_skip_task(&self, subject: String, id: String) -> Result<bool, AtomicError> {
        tasks::undo_skip(
            &self.node(),
            &ShortWaitPusher(self.pusher()),
            &subject,
            &id,
            local_clock(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Moves the due date (`YYYY-MM-DD`, "" for none) of an open task. False,
    /// and nothing written, when it is no longer `from`.
    pub async fn snooze_task(
        &self,
        subject: String,
        from: String,
        to: String,
    ) -> Result<bool, AtomicError> {
        tasks::snooze(
            &self.node(),
            &ShortWaitPusher(self.pusher()),
            &subject,
            &from,
            &to,
            local_clock(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// The task timer: the newest interval of the person's private Task time
    /// table, as the web app's My tasks shows it. JSON `{task, title,
    /// started_at, ended_at, paused, done}` (ms, `ended_at` null while it
    /// runs), or `null` when no timer was ever started or without an agent.
    pub async fn task_timer(&self) -> Result<String, AtomicError> {
        use atomic_lib::Storelike;
        if self.db.get_default_agent().is_err() {
            return Ok("null".into());
        }
        json(
            &tasks::task_timer(&self.db, local_clock())
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// Starts the timer on a task (closing the interval that is open) and
    /// moves it from Todo to Doing, as the web app's Play does. Answers as
    /// [`Self::task_timer`]; `null` when there is no Task time table yet: the
    /// web task page creates it on its first Play. Synced like any other edit.
    pub async fn start_task_timer(&self, subject: String) -> Result<String, AtomicError> {
        json(
            &tasks::start_task_timer(
                &self.node(),
                self.pusher().as_ref(),
                &subject,
                local_clock(),
            )
            .await
            .map_err(AtomicError::from)?,
        )
    }

    /// Pauses the running timer. Answers as [`Self::task_timer`].
    pub async fn pause_task_timer(&self) -> Result<String, AtomicError> {
        json(
            &tasks::pause_task_timer(&self.node(), self.pusher().as_ref(), local_clock())
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// Whether this person has the practice tasks for a new account already
    /// (finished or not). An error while that is not known: the personal drive
    /// is not on this device yet, or there is no agent.
    pub async fn has_onboarding_board(&self) -> Result<bool, AtomicError> {
        Ok(onboarding::has_onboarding_board(&self.db).await?)
    }

    /// Checks off the practice tasks whose step happened. Returns whether any
    /// was, so the caller lists the tasks again.
    pub async fn sync_onboarding(&self) -> Result<bool, AtomicError> {
        use atomic_lib::Storelike;
        if self.db.get_default_agent().is_err() {
            return Ok(false);
        }
        Ok(
            onboarding::sync_onboarding(&self.node(), self.pusher().as_ref(), local_clock())
                .await?,
        )
    }

    /// What changed lately in every drive, newest first, by whom. Read from the
    /// recents index, which the store's change events keep.
    /// `include_own` adds the person's own changes (the feed's "Show mine"),
    /// by `You`.
    pub async fn list_activity(
        &self,
        limit: u32,
        include_own: bool,
    ) -> Result<Vec<ActivityEntry>, AtomicError> {
        // Other agents' changes (the person's own are Recents, unless asked for),
        // each named: by the store, the server's profile, or the start of its key.
        Ok(self.activity_rows(None, limit as usize, include_own).await)
    }

    /// One page of the full Activity feed, newest first: the entries after the
    /// one at `before_at` (unix ms) with subject `before_subject` (the last entry
    /// of the previous page; both `None` for the first page). A page shorter than
    /// `limit` is the end of the feed.
    pub async fn list_activity_page(
        &self,
        before_at: Option<i64>,
        before_subject: Option<String>,
        limit: u32,
        include_own: bool,
    ) -> Result<Vec<ActivityEntry>, AtomicError> {
        let before = before_at.map(|at| (at, before_subject.unwrap_or_default()));
        Ok(self
            .activity_rows(before, limit as usize, include_own)
            .await)
    }

    /// Record that this device opened `subject` in `drive`. Local to the device:
    /// nothing is committed or synced.
    #[frb(sync)]
    pub fn note_resource_opened(&self, drive: String, subject: String) {
        self.recents
            .note_opened(&drive, &subject, super::simple::state::now_ms());
    }

    /// The `limit` resources of `drive` this device opened last, newest first, as
    /// JSON `[{subject, title, class_name, opened_at, task?, parent_name?}]`.
    /// Resources that are gone are left out. `task` is `{done, due, progress,
    /// assignees}` for a task, `parent_name` the table or folder of a task, or
    /// of a row whose class has no name here.
    pub async fn list_recent_resources(
        &self,
        drive: String,
        limit: u32,
    ) -> Result<String, AtomicError> {
        let rows =
            lists::list_recent_resources(&self.db, &self.recents, &drive, limit as usize).await;
        rows_json(self, rows).await
    }

    /// The children of `parent` in the web sidebar's order, as JSON `{total,
    /// children: [{subject, title, class_name, expandable, emoji?, icon_file?,
    /// image_url?}]}`: the first `limit` by `sortOrder` (else creation time),
    /// without the standard folders, AI chats and meetings the web leaves out.
    pub async fn list_children(&self, parent: String, limit: u32) -> Result<String, AtomicError> {
        json(
            &lists::list_children(&self.db, &parent, limit as usize)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// The person's favorites (all drives), newest added first, as JSON
    /// `[{subject, title, class_name, opened_at}]` (`opened_at` is always 0).
    /// Favorites that are gone or unreadable are left out.
    pub async fn list_favorites(&self, limit: u32) -> Result<String, AtomicError> {
        let rows = lists::list_favorites(&self.db, limit as usize)
            .await
            .map_err(AtomicError::from)?;
        rows_json(self, rows).await
    }

    /// What others shared with the person (the web app's Shared with me),
    /// newest first, as JSON rows like [`Self::list_favorites`].
    pub async fn list_shared_with_me(&self, limit: u32) -> Result<String, AtomicError> {
        let rows = lists::list_shared_with_me(&self.db, limit as usize)
            .await
            .map_err(AtomicError::from)?;
        rows_json(self, rows).await
    }

    /// The ontologies in `drive`, as JSON rows like [`Self::list_favorites`].
    pub async fn list_ontologies(&self, drive: String) -> Result<String, AtomicError> {
        json(
            &lists::list_ontologies(&self.db, &drive)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// The apps of `drive`, its own first, then the installed ones, as JSON
    /// rows like [`Self::list_favorites`].
    pub async fn list_apps(&self, drive: String) -> Result<String, AtomicError> {
        json(
            &lists::list_apps(&self.db, &drive)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// The person's conversations (DMs and group chats), as JSON
    /// `[{subject, title, class_name, opened_at, last_message, emoji?}]`, newest
    /// activity first (`opened_at` is the time of the last message in ms, 0 for an
    /// empty or unreadable one, which come last in the order the private drive
    /// lists them). A conversation has no name of its own: its title is who else is
    /// in it, as the web app shows it. `last_message` is the text of the newest
    /// message ("" when there is none or it cannot be opened). `class_name` is
    /// `conversation`, which the app opens natively.
    pub async fn list_conversations(&self, limit: u32) -> Result<String, AtomicError> {
        // What others started, or said while this device was away, is fetched in
        // the background; the next list shows it.
        follow_conversations_in_background(self);
        json(
            &self
                .conversations
                .list(&self.db, limit as usize)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// The messages of a conversation, oldest first, as JSON `[{id, author,
    /// author_name, mine, text, c, reply_to?}]`: `id` the message's subject,
    /// `author` who signed it (an agent subject), `author_name` their name (the
    /// cached name or "Unknown member", never waiting on the network), `mine` when
    /// this device's agent wrote it, `text` the decrypted text (null when this
    /// agent cannot open it) and `c` its time in ms. Read from the local store;
    /// see [`follow_conversation`] to get the conversation onto this device.
    pub async fn read_conversation(&self, subject: String) -> Result<String, AtomicError> {
        json(
            &self
                .conversations
                .read(&self.db, &subject)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// Post `text` in a conversation as this device's agent: sealed with the
    /// conversation's newest epoch key, saved as a `SealedMessage` under it that
    /// only the author may write (as the web app does), and synced like any
    /// other edit. Returns the message's subject.
    pub async fn send_conversation_message(
        &self,
        subject: String,
        text: String,
    ) -> Result<String, AtomicError> {
        atomic_lib::host::conversations::send_message(
            &self.node(),
            self.pusher().as_ref(),
            &subject,
            &text,
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Get a conversation onto this device and follow it: fetched from the
    /// connected server when missing, and its new messages arrive over the open
    /// sync session. Errors (no session, not hosted there) are for the caller to
    /// ignore; reading what is already local does not need this.
    pub async fn follow_conversation(&self, subject: String) -> Result<(), AtomicError> {
        self.sync
            .follow_and_catch_up(&self.db, &subject)
            .await
            .map_err(AtomicError::network)
    }

    /// The entries of a chat, oldest first, as a JSON array of the fields the web
    /// app stores: `id`, `a`, `c`, `role`, `parts` (array) and the rest as is.
    pub async fn read_chat(&self, subject: String) -> Result<String, AtomicError> {
        json(
            &chats::read_chat(&self.db, &subject)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// The chat of a meeting or chat room, oldest first, as JSON `[{id, author,
    /// author_name, mine, kind, text, c, reply_to?, about?, about_title?}]`:
    /// `kind` is `text` (a message) or `event` (a system line of a meeting; a
    /// "Viewing" trail line has `about`, the resource viewed, and `about_title`).
    /// Read from the local store, never waiting on the network.
    pub async fn read_chat_room(&self, subject: String) -> Result<String, AtomicError> {
        json(
            &self
                .chat_rooms
                .read(&self.db, &subject)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    // ── Windows of long chats ────────────────────────────────────────────────
    //
    // A chat can hold hundreds of thousands of messages. The chat screens read it
    // in windows: `*_page(subject, None, 50)` for the newest 50, then
    // `*_page(subject, older, 50)` with the `older` cursor of the window before
    // as the person scrolls up, and `*_after(subject, newest, limit)` to pick up
    // what arrived since (a poll). Cursors are opaque strings; each call reads
    // only what its window covers.
    /// A window of an AI chat: JSON `{entries, older, newest}`, `entries` as
    /// [`read_chat`] gives them (oldest first), `older` the cursor of the window
    /// before (null at the start of the chat), `newest` the cursor of the last
    /// entry (null for an empty chat).
    pub async fn read_chat_page(
        &self,
        subject: String,
        before: Option<String>,
        limit: u32,
    ) -> Result<String, AtomicError> {
        json(
            &chats::read_chat_page(&self.db, &subject, before.as_deref(), limit as usize)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// The entries of an AI chat after the `after` cursor: JSON `{entries,
    /// newest, more}`, `newest` the cursor for the next call, `more` when
    /// `limit` cut the list.
    pub async fn read_chat_after(
        &self,
        subject: String,
        after: String,
        limit: u32,
    ) -> Result<String, AtomicError> {
        json(
            &chats::read_chat_after(&self.db, &subject, &after, limit as usize)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// A window of a meeting or chat room: JSON `{messages, older, newest}`,
    /// `messages` as [`read_chat_room`] gives them. See [`read_chat_page`].
    pub async fn read_chat_room_page(
        &self,
        subject: String,
        before: Option<String>,
        limit: u32,
    ) -> Result<String, AtomicError> {
        json(
            &self
                .chat_rooms
                .read_page(&self.db, &subject, before.as_deref(), limit as usize)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// The messages of a meeting or chat room after `after`: JSON `{messages,
    /// newest, more}`. See [`read_chat_after`].
    pub async fn read_chat_room_after(
        &self,
        subject: String,
        after: String,
        limit: u32,
    ) -> Result<String, AtomicError> {
        json(
            &self
                .chat_rooms
                .read_after(&self.db, &subject, &after, limit as usize)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// A window of a conversation: JSON `{messages, older, newest}`, `messages`
    /// as [`read_conversation`] gives them; only the window is decrypted.
    pub async fn read_conversation_page(
        &self,
        subject: String,
        before: Option<String>,
        limit: u32,
    ) -> Result<String, AtomicError> {
        json(
            &self
                .conversations
                .read_page(&self.db, &subject, before.as_deref(), limit as usize)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// The messages of a conversation after `after`: JSON `{messages, newest,
    /// more}`.
    pub async fn read_conversation_after(
        &self,
        subject: String,
        after: String,
        limit: u32,
    ) -> Result<String, AtomicError> {
        json(
            &self
                .conversations
                .read_after(&self.db, &subject, &after, limit as usize)
                .await
                .map_err(AtomicError::from)?,
        )
    }

    /// Post `text` in a meeting or chat room as this device's agent, as the web
    /// app does, so web clients show it. `reply_to` is the `id` of the message it
    /// answers. Returns the entry's id (`<page>#<key>`).
    pub async fn send_chat_room_message(
        &self,
        subject: String,
        text: String,
        reply_to: Option<String>,
    ) -> Result<String, AtomicError> {
        atomic_lib::host::chat_rooms::send_message(
            &self.node(),
            self.pusher().as_ref(),
            &subject,
            &text,
            reply_to.as_deref(),
        )
        .await
        .map_err(AtomicError::from)
    }

    // ── Blocked people ───────────────────────────────────────────────────────

    /// The people this person blocked, newest first, as JSON `[{subject, name,
    /// blocked_at, picture?}]`. Read from the local store.
    pub async fn list_blocked_people(&self) -> Result<String, AtomicError> {
        json(&blocked::list_blocked(&self.db, &self.profiles).await)
    }

    /// Block `agent`: their DMs, messages and notifications are hidden on every
    /// device of this person. Nobody else can see it.
    pub async fn block_person(&self, agent: String) -> Result<(), AtomicError> {
        blocked::block_person(
            &self.node(),
            self.pusher().as_ref(),
            &agent,
            super::simple::state::now_ms(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Take `agent` off the list again.
    pub async fn unblock_person(&self, agent: String) -> Result<(), AtomicError> {
        blocked::unblock_person(&self.node(), self.pusher().as_ref(), &agent)
            .await
            .map_err(AtomicError::from)
    }

    // ── Comments on any resource ─────────────────────────────────────────────

    /// The comments about `about` (every comment, when `None`), in `drive` or in
    /// every drive this store holds, oldest first, as JSON `[{id, page, drive,
    /// about, author, mine, text, c, reply_to?, edited?, mentions, blocked?}]`.
    /// `drive` of a comment is the drive its page lives in: who can read it. Read from the
    /// local store, never waiting on the network.
    pub async fn read_comments(
        &self,
        about: Option<String>,
        drive: Option<String>,
    ) -> Result<String, AtomicError> {
        json(
            &atomic_lib::host::comments::read_comments(
                &self.db,
                about.as_deref(),
                drive.as_deref(),
            )
            .await
            .map_err(AtomicError::from)?,
        )
    }

    /// Comment `text` (markdown; mentions as `[@id="<subject>" label="<name>"]`)
    /// on `about` as this device's agent, as the web app's comment panel does.
    /// It lands in the `Comments` folder of `drive` (the drive of `about` when
    /// `None`), so that drive's readers read it. `reply_to` is the `id` of the
    /// comment answered. `anchor` places it at a spot in `about` (a W3C Web
    /// Annotation `FragmentSelector` value; for a PDF an RFC 3778 fragment
    /// such as `page=3&viewrect=120,300,0,0`); `readComments` gives it back.
    /// Returns the comment's id (`<page>#<key>`).
    pub async fn post_comment(
        &self,
        about: String,
        drive: Option<String>,
        text: String,
        reply_to: Option<String>,
        anchor: Option<String>,
    ) -> Result<String, AtomicError> {
        atomic_lib::host::comments::post_comment(
            &self.node(),
            self.pusher().as_ref(),
            &about,
            drive.as_deref(),
            &text,
            reply_to.as_deref(),
            anchor.as_deref(),
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Replace the text of this agent's own comment `id`.
    pub async fn edit_comment(&self, id: String, text: String) -> Result<(), AtomicError> {
        atomic_lib::host::comments::edit_comment(&self.node(), self.pusher().as_ref(), &id, &text)
            .await
            .map_err(AtomicError::from)
    }

    /// Remove this agent's own comment `id`.
    pub async fn delete_comment(&self, id: String) -> Result<(), AtomicError> {
        atomic_lib::host::comments::delete_comment(&self.node(), self.pusher().as_ref(), &id)
            .await
            .map_err(AtomicError::from)
    }

    /// Full-text search (type-ahead on the last word) across every drive of this
    /// store, or only in `drive` when given. JSON
    /// `[{subject, title, class_name, drive, score}]`, best first; `drive` is the
    /// drive the hit lives in ("" when unknown). `classes` (`drive`, `aichat`,
    /// `conversation`, `chatroom`, or class URLs; empty: any) keeps only
    /// resources of those classes, applied before the limit.
    pub async fn search(
        &self,
        drive: Option<String>,
        query: String,
        limit: u32,
        classes: Vec<String>,
    ) -> Result<String, AtomicError> {
        let limit = limit as usize;
        let readable = Readable::new(&self.db);
        // More hits than asked for, while those of another account of this
        // device are in the way.
        let mut fetch = limit;
        loop {
            let hits = lists::search_classes(&self.db, drive.as_deref(), &query, fetch, &classes)
                .map_err(AtomicError::from)?;
            let last = hits.len() < fetch || fetch >= limit * 16;
            let mut rows = Vec::new();
            for hit in hits {
                if rows.len() < limit
                    && readable
                        .has(hit["subject"].as_str().unwrap_or_default())
                        .await
                {
                    rows.push(hit);
                }
            }
            if last || rows.len() >= limit {
                return rows_json(self, rows).await;
            }
            fetch *= 4;
        }
    }

    /// Read the search index once so the first keystroke is not cold. Call it
    /// after the first frame; it runs on a blocking thread and never fails.
    pub async fn warm_search(&self) -> Result<(), AtomicError> {
        let store = self.db.clone();
        let _ = tokio::task::spawn_blocking(move || lists::warm_search(&store)).await;
        Ok(())
    }

    /// The URL that shows `subject` in the data-browser of the connected server,
    /// for a webview. Errors when no server is connected (`open_ws_sync`).
    #[frb(sync)]
    pub fn resource_web_url(&self, subject: String) -> Result<String, AtomicError> {
        let origin = self
            .sync
            .origin()
            .ok_or_else(|| AtomicError::invalid("Not connected to a server"))?;
        Ok(format!(
            "{origin}/app/show?subject={}",
            urlencoding::encode(&subject)
        ))
    }

    /// Start an AI chat named `name` in the agent's private drive, as the web
    /// app's AI sidebar does. Returns the chat's subject.
    pub async fn create_ai_chat(&self, name: String) -> Result<String, AtomicError> {
        chats::create_ai_chat(&self.node(), self.pusher().as_ref(), &name)
            .await
            .map_err(AtomicError::from)
    }

    /// Add a message to a chat: `role` is `user` or `assistant`, `parts_json` the
    /// message's parts as the web app stores them (`[{"type":"text","text":…}]`).
    /// It goes on the newest page with room, or on a new page. Returns the entry's
    /// id (`<page>#<key>`).
    pub async fn append_chat_entry(
        &self,
        chat: String,
        role: String,
        parts_json: String,
    ) -> Result<String, AtomicError> {
        chats::append_chat_entry(
            &self.node(),
            self.pusher().as_ref(),
            &chat,
            &role,
            &parts_json,
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Create a resource of `class_url` named `name` ("Untitled" when empty)
    /// under `drive`, signed by this device's agent, and push it like every other
    /// local write. Returns its subject.
    pub async fn create_resource_of_class(
        &self,
        drive: String,
        class_url: String,
        name: String,
    ) -> Result<String, AtomicError> {
        atomic_lib::host::create::create_resource_of_class(
            &self.node(),
            self.pusher().as_ref(),
            &drive,
            &class_url,
            &name,
        )
        .await
        .map_err(AtomicError::from)
    }

    /// A document named `name` under `parent`, its body written from the
    /// Markdown `text` (a template). Returns its subject. Pushed like every
    /// local write.
    pub async fn create_document(
        &self,
        parent: String,
        name: String,
        text: String,
    ) -> Result<String, AtomicError> {
        atomic_lib::host::create::create_document(
            &self.node(),
            self.pusher().as_ref(),
            &parent,
            &name,
            &text,
        )
        .await
        .map_err(AtomicError::from)
    }

    /// A document named `name` under `parent` whose body is a copy of the
    /// document `source` (a template). Returns its subject.
    pub async fn create_document_from(
        &self,
        parent: String,
        name: String,
        source: String,
    ) -> Result<String, AtomicError> {
        atomic_lib::host::create::create_document_from(
            &self.node(),
            self.pusher().as_ref(),
            &parent,
            &name,
            &source,
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Move `subject` under `new_parent` at `index` among the parent's children as
    /// the sidebar lists them (an index past the end appends), as the web app's
    /// drag and drop does: `parent` when it changes, a fractional `sortOrder`
    /// always. Refuses its own descendants. Pushed like every local write.
    pub async fn move_resource(
        &self,
        subject: String,
        new_parent: String,
        index: u32,
    ) -> Result<(), AtomicError> {
        atomic_lib::host::move_resource::move_resource(
            &self.node(),
            self.pusher().as_ref(),
            &subject,
            &new_parent,
            index as usize,
        )
        .await
        .map_err(AtomicError::from)
    }

    /// Import a whole AI chat at once: an AI chat named `name` in the agent's
    /// private drive with every message of `entries_json`, a JSON array of
    /// `{role, parts, c}` (`parts` as `append_chat_entry` takes them, as an array
    /// or its JSON string; `c` the message's time in ms, now when absent), oldest
    /// first. One commit per 256 messages instead of one per message. Returns the
    /// chat's subject.
    pub async fn import_ai_chat(
        &self,
        name: String,
        entries_json: String,
    ) -> Result<String, AtomicError> {
        use atomic_lib::Storelike;
        let node = self.node();
        let author = node
            .db()
            .get_default_agent()
            .map_err(AtomicError::from)?
            .subject
            .to_string();
        let raw: Vec<serde_json::Value> =
            serde_json::from_str(&entries_json).map_err(|e| AtomicError::invalid(e.to_string()))?;
        let now = super::simple::state::now_ms();
        let entries: Vec<atomic_lib::chat_log::Entry> = raw
            .iter()
            .map(|e| {
                let mut entry = atomic_lib::chat_log::Entry::new(
                    author.clone(),
                    "",
                    e["c"].as_i64().unwrap_or(now),
                );
                let role = e["role"].as_str().unwrap_or("user");
                let parts = match &e["parts"] {
                    serde_json::Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                entry.extra.insert("role".into(), role.into());
                entry.extra.insert("parts".into(), parts.as_str().into());
                entry
            })
            .collect();
        chats::import_ai_chat(&node, self.pusher().as_ref(), &name, &entries)
            .await
            .map_err(AtomicError::from)
    }

    /// One script of the assistant in the agent shell (`atomic_lib::host::shell`),
    /// on this handle's store and as its agent. `drive` is `$DRIVE`, where
    /// commands work unless told otherwise; `drives` is `$DRIVES`. Without
    /// `write` every change is refused. Answers `{text, exitCode, changed}`:
    /// `text` is what the model reads. It runs on a thread of its own, within
    /// the shell's limits (10 s, a 64 KiB script, capped output); what it wrote
    /// is queued and pushed like any other local write. What the model is told
    /// about it is [`shell_tool_description`].
    pub async fn run_shell(
        &self,
        script: String,
        drive: Option<String>,
        drives: Vec<String>,
        write: bool,
    ) -> Result<String, String> {
        let node = super::simple::state::node_as_now(&self.db);
        let call = shell::Script {
            script,
            drive: drive.filter(|d| !d.is_empty()),
            drives,
            write,
        };
        let ran = shell::run(&node, self.pusher(), call).await?;
        Ok(serde_json::json!({
            "text": ran.text(),
            "exitCode": ran.exit_code,
            "changed": ran.changed,
        })
        .to_string())
    }
}

/// Conversations are drives of their own, listed in neither `drives` nor (for
/// ones someone else started) the private drive; so nothing else brings them
/// here or subscribes to them. This does, in the background and one run at a
/// time per handle: for every conversation the private drive lists and every
/// one the connected server finds the person in (`GET /conversations`, as the
/// web app asks), fetch it when missing, subscribe, and ask for what was said
/// while this device was away. Errors (no session, no endpoint) are left for
/// the next run. The same server is asked what others shared with the person
/// (`GET /shared-with-me`), for their Inbox.
pub(crate) fn follow_conversations_in_background(store: &AtomicStore) {
    use std::sync::atomic::Ordering;
    if store.following.swap(true, Ordering::SeqCst) {
        return;
    }
    let store = store.another();
    tokio::spawn(async move {
        let _busy = atomic_lib::host::activity_status::begin(
            atomic_lib::host::activity_status::Kind::Drives,
        );
        let followed = follow_conversations(&store.db, &store.sync).await;
        tracing::info!("[conversations] followed {followed}");
        if let Err(e) = store.record_shares().await {
            tracing::debug!("[shared] not asked: {e}");
        }
        store.following.store(false, Ordering::SeqCst);
    });
}

impl AtomicStore {
    /// Puts what the connected server says was shared with the person in their
    /// Inbox.
    #[frb(ignore)]
    async fn record_shares(&self) -> Result<(), String> {
        let Some(origin) = self.sync.origin() else {
            return Ok(());
        };
        let agent = atomic_lib::Storelike::get_default_agent(self.db.as_ref()).ok();
        let url = format!("{}/shared-with-me", origin.trim_end_matches('/'));
        let answer = atomic_lib::client::fetch_body(&url, "application/json", agent.as_ref())
            .await
            .map_err(|e| e.to_string())?;
        // The person changed while the server answered.
        if atomic_lib::Storelike::get_default_agent(self.db.as_ref()).ok().map(|a| a.subject)
            != agent.map(|a| a.subject)
        {
            return Ok(());
        }
        let (node, pusher) = (self.node(), ShortWaitPusher(self.pusher()));
        self.news
            .record_shares(self.news_sources(&node, &pusher), &answer)
            .await
            .map_err(|e| e.to_string())
    }
}

async fn follow_conversations(store: &Arc<atomic_lib::Db>, sync: &SyncSession) -> usize {
    let mut subjects = lists::private_drive_list(store, atomic_lib::urls::CONVERSATIONS)
        .await
        .unwrap_or_default();
    if let Some(origin) = sync.origin() {
        let agent = atomic_lib::Storelike::get_default_agent(store.as_ref()).ok();
        let url = format!("{}/conversations", origin.trim_end_matches('/'));
        if let Ok(body) =
            atomic_lib::client::fetch_body(&url, atomic_lib::parse::JSON_AD_MIME, agent.as_ref())
                .await
        {
            for found in conversations_in_json_ad(&body) {
                if !subjects.contains(&found) {
                    subjects.push(found);
                }
            }
        }
    }
    let mut followed = 0;
    for subject in subjects {
        if sync.follow_and_catch_up(store, &subject).await.is_ok() {
            followed += 1;
        }
    }
    followed
}

/// The subjects `GET /conversations` lists: the `conversations` property of
/// its JSON-AD body (links, or nested resources with an `@id`).
fn conversations_in_json_ad(body: &str) -> Vec<String> {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let root = match &json {
        serde_json::Value::Array(items) => items.first().unwrap_or(&json),
        other => other,
    };
    root.get(atomic_lib::urls::CONVERSATIONS)
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| match item {
                    serde_json::Value::String(s) => Some(s.clone()),
                    other => other
                        .get("@id")
                        .and_then(|id| id.as_str())
                        .map(str::to_string),
                })
                .collect()
        })
        .unwrap_or_default()
}

// ── The default store ──────────────────────────────────────────────────────

/// [`AtomicStore::resource_icons`] on the default store.
pub async fn resource_icons(subjects: Vec<String>) -> Result<String, String> {
    store()?.resource_icons(subjects).await.map_err(msg)
}

/// [`AtomicStore::list_ai_chats`] on the default store.
pub async fn list_ai_chats(limit: u32, offset: u32) -> Result<String, String> {
    store()?.list_ai_chats(limit, offset).await.map_err(msg)
}

/// [`AtomicStore::list_notifications`] on the default store.
pub async fn list_notifications(limit: u32) -> Result<String, String> {
    store()?.list_notifications(limit).await.map_err(msg)
}

/// [`AtomicStore::mark_notification_read`] on the default store.
pub async fn mark_notification_read(subject: String) -> Result<(), String> {
    store()?.mark_notification_read(subject).await.map_err(msg)
}

/// [`AtomicStore::open_notification`] on the default store.
pub async fn open_notification(subject: String) -> Result<(), String> {
    store()?.open_notification(subject).await.map_err(msg)
}

/// [`AtomicStore::list_news`] on the default store.
pub async fn list_news() -> Result<String, String> {
    store()?.list_news().await.map_err(msg)
}

/// [`AtomicStore::acknowledge_news`] on the default store.
pub async fn acknowledge_news(token: u32) -> Result<(), String> {
    store()?.acknowledge_news(token).await.map_err(msg)
}

/// [`AtomicStore::skip_news`] on the default store.
pub async fn skip_news() -> Result<(), String> {
    store()?.skip_news().await.map_err(msg)
}

/// [`AtomicStore::list_my_tasks`] on the default store.
pub async fn list_my_tasks() -> Result<String, String> {
    store()?.list_my_tasks().await.map_err(msg)
}

/// [`AtomicStore::set_task_done`] on the default store.
pub async fn set_task_done(subject: String, done: bool) -> Result<(), String> {
    store()?.set_task_done(subject, done).await.map_err(msg)
}

/// [`AtomicStore::add_subtask`] on the default store.
pub async fn add_subtask(parent: String, title: String) -> Result<String, String> {
    store()?.add_subtask(parent, title).await.map_err(msg)
}

/// [`AtomicStore::check_off_task`] on the default store.
pub async fn check_off_task(subject: String, id: String, at: i64) -> Result<bool, String> {
    store()?.check_off_task(subject, id, at).await.map_err(msg)
}

/// [`AtomicStore::reopen_task`] on the default store.
pub async fn reopen_task(subject: String, at: i64) -> Result<bool, String> {
    store()?.reopen_task(subject, at).await.map_err(msg)
}

/// [`AtomicStore::add_task`] on the default store.
pub async fn add_task(text: String, id: String, at: i64) -> Result<bool, String> {
    store()?.add_task(text, id, at).await.map_err(msg)
}

/// [`AtomicStore::refine_task`] on the default store.
pub async fn refine_task(
    text: String,
    id: String,
    title: String,
    due: String,
    repeat: String,
) -> Result<bool, String> {
    store()?
        .refine_task(text, id, title, due, repeat)
        .await
        .map_err(msg)
}

/// [`AtomicStore::skip_task`] on the default store.
pub async fn skip_task(subject: String, id: String, at: i64) -> Result<bool, String> {
    store()?.skip_task(subject, id, at).await.map_err(msg)
}

/// [`AtomicStore::undo_skip_task`] on the default store.
pub async fn undo_skip_task(subject: String, id: String) -> Result<bool, String> {
    store()?.undo_skip_task(subject, id).await.map_err(msg)
}

/// [`AtomicStore::snooze_task`] on the default store.
pub async fn snooze_task(subject: String, from: String, to: String) -> Result<bool, String> {
    store()?.snooze_task(subject, from, to).await.map_err(msg)
}

/// [`AtomicStore::task_timer`] on the default store.
pub async fn task_timer() -> Result<String, String> {
    store()?.task_timer().await.map_err(msg)
}

/// [`AtomicStore::start_task_timer`] on the default store.
pub async fn start_task_timer(subject: String) -> Result<String, String> {
    store()?.start_task_timer(subject).await.map_err(msg)
}

/// [`AtomicStore::pause_task_timer`] on the default store.
pub async fn pause_task_timer() -> Result<String, String> {
    store()?.pause_task_timer().await.map_err(msg)
}

/// [`AtomicStore::has_onboarding_board`] on the default store.
pub async fn has_onboarding_board() -> Result<bool, String> {
    store()?.has_onboarding_board().await.map_err(msg)
}

/// [`AtomicStore::sync_onboarding`] on the default store.
pub async fn sync_onboarding() -> Result<bool, String> {
    store()?.sync_onboarding().await.map_err(msg)
}

/// [`AtomicStore::list_activity`] on the default store.
pub async fn list_activity(limit: u32, include_own: bool) -> Result<Vec<ActivityEntry>, String> {
    store()?
        .list_activity(limit, include_own)
        .await
        .map_err(msg)
}

/// [`AtomicStore::list_activity_page`] on the default store.
pub async fn list_activity_page(
    before_at: Option<i64>,
    before_subject: Option<String>,
    limit: u32,
    include_own: bool,
) -> Result<Vec<ActivityEntry>, String> {
    store()?
        .list_activity_page(before_at, before_subject, limit, include_own)
        .await
        .map_err(msg)
}

/// [`AtomicStore::note_resource_opened`] on the default store.
#[frb(sync)]
pub fn note_resource_opened(drive: String, subject: String) {
    if let Ok(store) = store() {
        store.note_resource_opened(drive, subject);
    }
}

/// [`AtomicStore::list_recent_resources`] on the default store.
pub async fn list_recent_resources(drive: String, limit: u32) -> Result<String, String> {
    store()?
        .list_recent_resources(drive, limit)
        .await
        .map_err(msg)
}

/// [`AtomicStore::list_children`] on the default store.
pub async fn list_children(parent: String, limit: u32) -> Result<String, String> {
    store()?.list_children(parent, limit).await.map_err(msg)
}

/// [`AtomicStore::list_favorites`] on the default store.
pub async fn list_favorites(limit: u32) -> Result<String, String> {
    store()?.list_favorites(limit).await.map_err(msg)
}

/// [`AtomicStore::list_shared_with_me`] on the default store.
pub async fn list_shared_with_me(limit: u32) -> Result<String, String> {
    store()?.list_shared_with_me(limit).await.map_err(msg)
}

/// [`AtomicStore::list_ontologies`] on the default store.
pub async fn list_ontologies(drive: String) -> Result<String, String> {
    store()?.list_ontologies(drive).await.map_err(msg)
}

/// [`AtomicStore::list_apps`] on the default store.
pub async fn list_apps(drive: String) -> Result<String, String> {
    store()?.list_apps(drive).await.map_err(msg)
}

/// [`AtomicStore::list_conversations`] on the default store.
pub async fn list_conversations(limit: u32) -> Result<String, String> {
    store()?.list_conversations(limit).await.map_err(msg)
}

/// [`AtomicStore::read_conversation`] on the default store.
pub async fn read_conversation(subject: String) -> Result<String, String> {
    store()?.read_conversation(subject).await.map_err(msg)
}

/// [`AtomicStore::send_conversation_message`] on the default store.
pub async fn send_conversation_message(subject: String, text: String) -> Result<String, String> {
    store()?
        .send_conversation_message(subject, text)
        .await
        .map_err(msg)
}

/// [`AtomicStore::follow_conversation`] on the default store.
pub async fn follow_conversation(subject: String) -> Result<(), String> {
    store()?.follow_conversation(subject).await.map_err(msg)
}

/// [`AtomicStore::read_chat`] on the default store.
pub async fn read_chat(subject: String) -> Result<String, String> {
    store()?.read_chat(subject).await.map_err(msg)
}

/// [`AtomicStore::read_chat_room`] on the default store.
pub async fn read_chat_room(subject: String) -> Result<String, String> {
    store()?.read_chat_room(subject).await.map_err(msg)
}

/// [`AtomicStore::read_chat_page`] on the default store.
pub async fn read_chat_page(
    subject: String,
    before: Option<String>,
    limit: u32,
) -> Result<String, String> {
    store()?
        .read_chat_page(subject, before, limit)
        .await
        .map_err(msg)
}

/// [`AtomicStore::read_chat_after`] on the default store.
pub async fn read_chat_after(subject: String, after: String, limit: u32) -> Result<String, String> {
    store()?
        .read_chat_after(subject, after, limit)
        .await
        .map_err(msg)
}

/// [`AtomicStore::read_chat_room_page`] on the default store.
pub async fn read_chat_room_page(
    subject: String,
    before: Option<String>,
    limit: u32,
) -> Result<String, String> {
    store()?
        .read_chat_room_page(subject, before, limit)
        .await
        .map_err(msg)
}

/// [`AtomicStore::read_chat_room_after`] on the default store.
pub async fn read_chat_room_after(
    subject: String,
    after: String,
    limit: u32,
) -> Result<String, String> {
    store()?
        .read_chat_room_after(subject, after, limit)
        .await
        .map_err(msg)
}

/// [`AtomicStore::read_conversation_page`] on the default store.
pub async fn read_conversation_page(
    subject: String,
    before: Option<String>,
    limit: u32,
) -> Result<String, String> {
    store()?
        .read_conversation_page(subject, before, limit)
        .await
        .map_err(msg)
}

/// [`AtomicStore::read_conversation_after`] on the default store.
pub async fn read_conversation_after(
    subject: String,
    after: String,
    limit: u32,
) -> Result<String, String> {
    store()?
        .read_conversation_after(subject, after, limit)
        .await
        .map_err(msg)
}

/// [`AtomicStore::send_chat_room_message`] on the default store.
pub async fn send_chat_room_message(
    subject: String,
    text: String,
    reply_to: Option<String>,
) -> Result<String, String> {
    store()?
        .send_chat_room_message(subject, text, reply_to)
        .await
        .map_err(msg)
}

/// [`AtomicStore::list_blocked_people`] on the default store.
pub async fn list_blocked_people() -> Result<String, String> {
    store()?.list_blocked_people().await.map_err(msg)
}

/// [`AtomicStore::block_person`] on the default store.
pub async fn block_person(agent: String) -> Result<(), String> {
    store()?.block_person(agent).await.map_err(msg)
}

/// [`AtomicStore::unblock_person`] on the default store.
pub async fn unblock_person(agent: String) -> Result<(), String> {
    store()?.unblock_person(agent).await.map_err(msg)
}

/// [`AtomicStore::search`] on the default store.
pub async fn search(
    drive: Option<String>,
    query: String,
    limit: u32,
    classes: Vec<String>,
) -> Result<String, String> {
    store()?
        .search(drive, query, limit, classes)
        .await
        .map_err(msg)
}

/// [`AtomicStore::warm_search`] on the default store.
pub async fn warm_search() -> Result<(), String> {
    store()?.warm_search().await.map_err(msg)
}

/// [`AtomicStore::resource_web_url`] on the default store.
#[frb(sync)]
pub fn resource_web_url(subject: String) -> Result<String, String> {
    store()?.resource_web_url(subject).map_err(msg)
}

/// [`AtomicStore::create_ai_chat`] on the default store.
pub async fn create_ai_chat(name: String) -> Result<String, String> {
    store()?.create_ai_chat(name).await.map_err(msg)
}

/// [`AtomicStore::append_chat_entry`] on the default store.
pub async fn append_chat_entry(
    chat: String,
    role: String,
    parts_json: String,
) -> Result<String, String> {
    store()?
        .append_chat_entry(chat, role, parts_json)
        .await
        .map_err(msg)
}

/// [`AtomicStore::create_resource_of_class`] on the default store.
pub async fn create_resource_of_class(
    drive: String,
    class_url: String,
    name: String,
) -> Result<String, String> {
    store()?
        .create_resource_of_class(drive, class_url, name)
        .await
        .map_err(msg)
}

/// [`AtomicStore::move_resource`] on the default store.
pub async fn move_resource(subject: String, new_parent: String, index: u32) -> Result<(), String> {
    store()?
        .move_resource(subject, new_parent, index)
        .await
        .map_err(msg)
}

/// [`AtomicStore::import_ai_chat`] on the default store.
pub async fn import_ai_chat(name: String, entries_json: String) -> Result<String, String> {
    store()?
        .import_ai_chat(name, entries_json)
        .await
        .map_err(msg)
}

/// [`AtomicStore::run_shell`] on the default store.
pub async fn run_shell(
    script: String,
    drive: Option<String>,
    drives: Vec<String>,
    write: bool,
) -> Result<String, String> {
    store()?.run_shell(script, drive, drives, write).await
}

/// What the model is told about the tool that calls [`run_shell`].
#[frb(sync)]
pub fn shell_tool_description(write: bool) -> String {
    shell::description(write)
}
