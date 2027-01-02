//! Per drive: with whom it syncs, how far that is, and how it ended, for the
//! status line of a drive in the UI. In memory only, since the app started.
//!
//! The transports report here: a dial with a [`Run`] (dropping it unfinished
//! is a failed attempt, so an early return or a timeout counts), a device that
//! dialled us with [`serve`] and [`note_push`]. [`snapshot`] turns it into one
//! [`Status`] per drive. A failure is only ever an attempt that really failed,
//! with nothing that succeeded since it began.
//!
//! A side can also have changes that this device did not take
//! ([`Run::not_taken`], [`change_not_taken`]). That outranks an exchange that
//! completed, with whichever side and whenever, for as long as it is true: until
//! this device has those changes by any route ([`settle`]), or an exchange with
//! that same side completes.

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;

use crate::Storelike;

/// A run that heard nothing for this long is over, whatever its transport
/// thinks: longer than any exchange waits for its next frame.
const STALLED_MS: i64 = 130_000;

/// What is on the other side.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    Device,
    Server,
}

/// The other side: a device by its node id, a server by its origin.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Party {
    pub kind: Kind,
    pub id: String,
}

impl Party {
    pub fn device(node_id: &str) -> Self {
        Self {
            kind: Kind::Device,
            id: node_id.to_string(),
        }
    }

    pub fn server(origin: &str) -> Self {
        Self {
            kind: Kind::Server,
            id: origin.trim_end_matches('/').to_string(),
        }
    }
}

/// How a drive stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    /// A first attempt is dialling; nobody answered yet.
    Connecting,
    /// Exchanging right now.
    Syncing,
    /// The last exchange completed.
    Done,
    /// Linked to a device over a transport that does not say how far it is
    /// ([`add_linked`]). Changes cross by themselves.
    Connected,
    /// The last attempt got no connection.
    Unreachable,
    /// The last attempt connected, but ended before it was complete.
    Stopped,
    /// The other side has changes that this device did not take.
    NotTaken,
    /// The account lists the drive and it is not on this device.
    Waiting,
}

impl State {
    /// The name a UI keys on.
    pub fn name(self) -> &'static str {
        match self {
            State::Connecting => "connecting",
            State::Syncing => "syncing",
            State::Done => "done",
            State::Connected => "connected",
            State::Unreachable => "unreachable",
            State::Stopped => "stopped",
            State::NotTaken => "not_taken",
            State::Waiting => "waiting",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    /// The drive, as it was last spelled.
    pub drive: String,
    pub state: State,
    /// With whom; `None` only while waiting.
    pub party: Option<Party>,
    /// What the other side called itself, when it said so to this registry.
    pub name: Option<String>,
    pub received: u32,
    /// How many items the other side said it would send.
    pub expected: Option<u32>,
    /// The other side is connected now, so later changes arrive by themselves.
    pub connected: bool,
    /// When an exchange last completed (ms since the epoch).
    pub last_ok_ms: Option<i64>,
    /// After a failure: whether it is tried again without anyone asking.
    pub retrying: bool,
    /// Only for [`State::NotTaken`]: connecting to that device yourself gets
    /// the changes.
    pub connect_to_get: bool,
    /// Only for [`State::Unreachable`]: nothing but the person's other devices
    /// could not be reached, never a server and never one that stopped halfway.
    pub devices_only: bool,
}

impl Status {
    /// `drive` is not here, and nothing was tried for it.
    pub fn waiting(drive: String) -> Self {
        Self {
            drive,
            state: State::Waiting,
            party: None,
            name: None,
            received: 0,
            expected: None,
            connected: false,
            last_ok_ms: None,
            retrying: false,
            connect_to_get: false,
            devices_only: false,
        }
    }
}

/// Who ends a run.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Owner {
    /// Our own attempt, by its [`Run`].
    Us,
    /// A device that dialled us, during the handshake: the [`Run`] or a push.
    Served,
    /// That same run once the link is live: a push, or the end of the link.
    Link,
}

struct Active {
    id: u64,
    party: Party,
    owner: Owner,
    name: Option<String>,
    started: i64,
    touched: i64,
    connected: bool,
    received: u32,
    expected: Option<u32>,
    /// Whether a failure is followed by another attempt.
    retrying: bool,
}

#[derive(Clone)]
struct Failure {
    name: Option<String>,
    at: i64,
    connected: bool,
    retrying: bool,
}

/// A change of `subject` that is on the other side: the state it has there, as
/// a version vector.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    subject: String,
    version: HashMap<String, i32>,
}

impl Change {
    /// The state in `update`, a snapshot or a delta. `None` when it cannot be
    /// read.
    pub fn update(store: &crate::Db, subject: &str, update: &[u8]) -> Option<Self> {
        Some(Self {
            subject: pure(store, subject),
            version: crate::loro::AtomicLoroDoc::vv_map_from_snapshot(update).ok()?,
        })
    }

    /// Whether `store` does not have it.
    pub fn is_missing_from(&self, store: &crate::Db) -> bool {
        if crate::sync::tombstones::is_tombstoned(store, &self.subject) {
            return false;
        }
        let here = crate::db::version_vectors::read(&*store.kv, self.subject.as_bytes())
            .unwrap_or_default();
        self.version
            .iter()
            .any(|(peer, counter)| here.get(peer).is_none_or(|have| have < counter))
    }
}

fn pure(store: &crate::Db, subject: &str) -> String {
    crate::Subject::from_raw(subject, store.get_base_domain().as_deref()).pure_id()
}

/// What one other side has and this device did not take.
struct NotTaken {
    name: Option<String>,
    at: i64,
    connect_to_get: bool,
    changes: Vec<Change>,
}

#[derive(Default)]
struct Drive {
    subject: String,
    runs: Vec<Active>,
    /// Per other side: when an exchange last completed, and its name.
    done: HashMap<Party, (i64, Option<String>)>,
    /// The last attempt of each other side that failed. Gone with the next
    /// success of any.
    failures: HashMap<Party, Failure>,
    /// Never empty changes; see [`settle`].
    not_taken: HashMap<Party, NotTaken>,
}

impl Drive {
    fn last_ok(&self) -> Option<i64> {
        self.done.values().map(|(at, _)| *at).max()
    }

    fn fail(&mut self, run: Active, now: i64) {
        // Something completed while this attempt ran: the drive is fine.
        if self.last_ok().is_some_and(|ok| ok >= run.started) {
            return;
        }
        let failure = Failure {
            name: run.name,
            at: now,
            connected: run.connected,
            retrying: run.retrying,
        };
        self.failures.insert(run.party, failure);
    }

    fn finish(&mut self, id: u64, now: i64) {
        if let Some(i) = self.runs.iter().position(|r| r.id == id) {
            let run = self.runs.remove(i);
            self.not_taken.remove(&run.party);
            self.done.insert(run.party, (now, run.name));
            self.failures.clear();
        }
    }
}

#[derive(Default)]
struct Registry {
    next: u64,
    drives: BTreeMap<String, Drive>,
    missing: Vec<String>,
}

impl Registry {
    fn drive(&mut self, subject: &str) -> &mut Drive {
        let drive = self.drives.entry(key(subject)).or_default();
        drive.subject = subject.to_string();
        drive
    }

    fn run(&mut self, id: u64) -> Option<&mut Active> {
        self.drives
            .values_mut()
            .flat_map(|d| d.runs.iter_mut())
            .find(|r| r.id == id)
    }

    fn begin(&mut self, drive: &str, party: Party, now: i64) -> u64 {
        self.next += 1;
        let id = self.next;
        self.drive(drive).runs.push(Active {
            id,
            party,
            owner: Owner::Us,
            name: None,
            started: now,
            touched: now,
            connected: false,
            received: 0,
            expected: None,
            retrying: true,
        });
        id
    }

    fn end(&mut self, id: u64, ok: bool, now: i64) {
        for drive in self.drives.values_mut() {
            if ok {
                drive.finish(id, now);
            } else if let Some(i) = drive.runs.iter().position(|r| r.id == id) {
                let run = drive.runs.remove(i);
                drive.fail(run, now);
            }
        }
    }

    /// The run ended with `changes` of the other side left out.
    fn not_taken(&mut self, id: u64, changes: Vec<Change>, connect_to_get: bool, now: i64) {
        for drive in self.drives.values_mut() {
            let Some(i) = drive.runs.iter().position(|r| r.id == id) else {
                continue;
            };
            let run = drive.runs.remove(i);
            drive.failures.remove(&run.party);
            let left = NotTaken {
                name: run.name,
                at: now,
                connect_to_get,
                changes,
            };
            drive.not_taken.insert(run.party, left);
            return;
        }
    }

    fn change_not_taken(
        &mut self,
        drive: &str,
        party: Party,
        change: Change,
        connect_to_get: bool,
        now: i64,
    ) {
        let not_taken = &mut self.drive(drive).not_taken;
        let left = not_taken.entry(party).or_insert(NotTaken {
            name: None,
            at: now,
            connect_to_get,
            changes: Vec::new(),
        });
        left.at = now;
        left.connect_to_get = connect_to_get;
        let earlier = left
            .changes
            .iter_mut()
            .find(|c| c.subject == change.subject);
        match earlier {
            // One entry per resource, however often it changes.
            Some(earlier) => {
                for (peer, counter) in change.version {
                    let known = earlier.version.entry(peer).or_default();
                    *known = counter.max(*known);
                }
            }
            None => left.changes.push(change),
        }
    }

    fn settle(&mut self, missing: impl Fn(&Change) -> bool) {
        for drive in self.drives.values_mut() {
            drive.not_taken.retain(|_, left| {
                // From the end, up to the first that is still missing: a look
                // that changes nothing reads one version.
                while left.changes.last().is_some_and(|c| !missing(c)) {
                    left.changes.pop();
                }
                !left.changes.is_empty()
            });
        }
    }

    fn snapshot(&self, now: i64, known: &HashMap<(String, Party), Known>) -> Vec<Status> {
        let mut out: Vec<Status> = self
            .drives
            .iter()
            .filter_map(|(key, drive)| {
                status(drive, now, |party| {
                    known
                        .get(&(key.clone(), party.clone()))
                        .cloned()
                        .unwrap_or_default()
                })
            })
            .collect();
        for missing in &self.missing {
            match out.iter_mut().find(|s| key(&s.drive) == key(missing)) {
                // Nobody who answered had it: waiting for one who does.
                Some(s) if matches!(s.state, State::Stopped | State::NotTaken | State::Done) => {
                    s.state = State::Waiting;
                    s.party = None;
                    s.name = None;
                    s.retrying = false;
                    s.connect_to_get = false;
                }
                Some(_) => {}
                None => out.push(Status::waiting(missing.clone())),
            }
        }
        out
    }
}

/// What the caller of [`snapshot`] knows about the other side of a drive.
#[derive(Clone, Debug, Default)]
pub struct Known {
    /// Connected for this drive right now.
    pub linked: bool,
    pub name: Option<String>,
}

fn status(drive: &Drive, now: i64, known: impl Fn(&Party) -> Known) -> Option<Status> {
    let last_ok_ms = drive.last_ok();
    let base = |state, party: &Party, name: &Option<String>| Status {
        drive: drive.subject.clone(),
        state,
        party: Some(party.clone()),
        name: known(party).name.or_else(|| name.clone()),
        received: 0,
        expected: None,
        connected: false,
        last_ok_ms,
        retrying: false,
        connect_to_get: false,
        devices_only: false,
    };
    let stalled = |r: &&Active| now - r.touched > STALLED_MS;

    let running = drive.runs.iter().filter(|r| r.connected && !stalled(r));
    if let Some(run) = running.max_by_key(|r| (r.received, r.id)) {
        return Some(Status {
            received: run.received,
            expected: run.expected,
            connected: true,
            ..base(State::Syncing, &run.party, &run.name)
        });
    }

    // One the person can do something about first, then one with a name.
    let left = drive.not_taken.iter().max_by_key(|(party, left)| {
        let named = left.name.is_some() || known(party).name.is_some();
        (left.connect_to_get, named, left.at)
    });
    if let Some((party, left)) = left {
        return Some(Status {
            connected: known(party).linked,
            connect_to_get: left.connect_to_get,
            ..base(State::NotTaken, party, &left.name)
        });
    }

    // Connected to a side that has everything: another device that is away
    // changes nothing about this drive.
    let linked = drive.done.iter().filter(|(party, _)| known(party).linked);
    if let Some((party, (_, name))) = linked.max_by_key(|(_, (at, _))| *at) {
        return Some(Status {
            connected: true,
            ..base(State::Done, party, name)
        });
    }

    let mut failures = drive.failures.clone();
    for run in drive.runs.iter().filter(stalled) {
        if last_ok_ms.is_none_or(|ok| ok < run.started) {
            let failure = Failure {
                name: run.name.clone(),
                at: run.touched + STALLED_MS,
                connected: run.connected,
                retrying: run.retrying,
            };
            failures.insert(run.party.clone(), failure);
        }
    }
    // A server first: other people's changes may wait there. A device with a
    // name says more than one that only announced itself.
    let failed = failures.iter().max_by_key(|(party, f)| {
        let named = f.name.is_some() || known(party).name.is_some();
        (party.kind == Kind::Server, named, f.at)
    });
    if let Some((party, failure)) = failed {
        let state = if failure.connected {
            State::Stopped
        } else {
            State::Unreachable
        };
        // Of all of them, not only the one that is told.
        let devices_only = failures
            .iter()
            .all(|(party, f)| party.kind == Kind::Device && !f.connected);
        return Some(Status {
            retrying: failure.retrying,
            devices_only,
            ..base(state, party, &failure.name)
        });
    }

    if let Some((party, (_, name))) = drive.done.iter().max_by_key(|(_, (at, _))| *at) {
        return Some(base(State::Done, party, name));
    }
    let run = drive.runs.iter().max_by_key(|r| r.id)?;
    Some(base(State::Connecting, &run.party, &run.name))
}

/// One key for both spellings of a drive, with or without a locator.
fn key(drive: &str) -> String {
    drive
        .trim_start_matches("did:ad:")
        .trim_start_matches("atomic:")
        .split('?')
        .next()
        .unwrap_or_default()
        .to_string()
}

static REGISTRY: Mutex<Option<Registry>> = Mutex::new(None);

fn with<T>(f: impl FnOnce(&mut Registry) -> T) -> T {
    let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(Default::default))
}

/// One attempt to sync a drive with one other side. Dropped before
/// [`Run::done`], it is a failed attempt.
#[must_use = "dropping it at once records a failed attempt"]
pub struct Run {
    id: u64,
}

/// An attempt starts: dialling `party` for `drive`.
pub fn begin(drive: &str, party: Party) -> Run {
    let id = with(|r| r.begin(drive, party, crate::utils::now()));
    Run { id }
}

impl Run {
    fn update(&self, f: impl FnOnce(&mut Active)) {
        with(|r| {
            if let Some(run) = r.run(self.id) {
                run.touched = crate::utils::now();
                f(run);
            }
        });
    }

    /// The other side answered.
    pub fn connected(&self) {
        self.update(|r| r.connected = true);
    }

    /// The other side said how many items it will send.
    pub fn expect(&self, items: usize) {
        self.update(|r| r.expected = Some(items as u32));
    }

    /// `items` more arrived.
    pub fn received(&self, items: usize) {
        self.update(|r| r.received += items as u32);
    }

    /// The exchange completed.
    pub fn done(self) {
        with(|r| r.end(self.id, true, crate::utils::now()));
    }

    /// The exchange completed, but this device left out `changes` of the other
    /// side. `connect_to_get`: connecting to it yourself gets them.
    pub fn not_taken(self, changes: Vec<Change>, connect_to_get: bool) {
        let now = crate::utils::now();
        with(|r| r.not_taken(self.id, changes, connect_to_get, now));
    }

    /// What the other side calls itself.
    pub fn named(&self, name: &str) {
        self.update(|r| r.name = Some(name.to_string()));
    }

    /// Something is still arriving or leaving.
    pub fn moving(&self) {
        self.update(|_| ());
    }

    /// It says nothing about the drive: another attempt takes over.
    pub fn cancel(self) {
        with(|r| {
            for drive in r.drives.values_mut() {
                drive.runs.retain(|run| run.id != self.id);
            }
        });
    }

    /// The rest arrives on the live link: [`note_push`] ends it, or
    /// [`link_closed`] when the link goes first.
    pub fn leave_to_the_link(self) {
        self.update(|r| r.owner = Owner::Link);
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        with(|r| {
            // Already ended, or no longer this one's to end: nothing.
            if r.run(self.id).is_some_and(|run| run.owner != Owner::Link) {
                r.end(self.id, false, crate::utils::now());
            }
        });
    }
}

/// The answers to a device that dialled us for `drive`: a `SYNC_DIFF` starts a
/// run (it says what that device is going to send), a `SYNC_OK` means both
/// sides were level already.
pub fn serve(
    drive: Option<&crate::Subject>,
    node_id: &str,
    name: Option<&str>,
    answers: &[Vec<u8>],
) -> Option<Run> {
    use crate::sync::protocol::{decode_sync_diff, tag};
    let drive = drive?;
    let answer = answers
        .iter()
        .find(|f| matches!(f.first(), Some(&tag::SYNC_DIFF | &tag::SYNC_OK)))?;
    let party = Party::device(node_id);
    // A new connection replaces the one an unfinished run was on.
    with(|r| {
        let runs = &mut r.drive(&drive.to_string()).runs;
        runs.retain(|run| run.party != party || run.owner == Owner::Us);
    });
    let run = begin(&drive.to_string(), party);
    run.update(|r| {
        r.owner = Owner::Served;
        r.connected = true;
        r.name = name.map(str::to_string);
    });
    if answer[0] == tag::SYNC_OK {
        run.done();
        return None;
    }
    run.expect(decode_sync_diff(&answer[1..]).map_or(0, |diff| diff.pull.len()));
    Some(run)
}

/// `frame` came from the device `node_id` and was answered with `answers`:
/// when it is a `SYNC_PUSH` that was taken, its items count for the run it
/// belongs to, and the last one completes that.
pub fn note_push(node_id: &str, frame: &[u8], answers: &[Vec<u8>]) {
    use crate::sync::protocol::{peek_sync_push, tag};
    let Some((drive, items, last)) = peek_sync_push(frame) else {
        return;
    };
    let refused = answers.iter().any(|a| a.first() == Some(&tag::ERROR));
    let party = Party::device(node_id);
    let now = crate::utils::now();
    with(|r| {
        let Some(id) = r
            .drives
            .get_mut(&key(drive))
            .and_then(|d| {
                d.runs
                    .iter_mut()
                    .find(|run| run.party == party && run.owner != Owner::Us)
            })
            .map(|run| {
                if !refused {
                    run.received += items as u32;
                }
                run.touched = now;
                run.id
            })
        else {
            return;
        };
        if refused || last {
            r.end(id, !refused, now);
        }
    });
}

/// This device did not take a `change` of `drive` that the device `node_id`
/// sent over a live link.
pub fn change_not_taken(drive: &str, node_id: &str, change: Change, connect_to_get: bool) {
    let now = crate::utils::now();
    let party = Party::device(node_id);
    with(|r| r.change_not_taken(drive, party, change, connect_to_get, now));
}

/// Whether `drive` may be here in part: an exchange about it is under way, or
/// the last one broke off after the other side answered.
pub fn is_arriving(drive: &str) -> bool {
    with(|r| {
        r.drives.get(&key(drive)).is_some_and(|d| {
            d.runs.iter().any(|run| run.connected) || d.failures.values().any(|f| f.connected)
        })
    })
}

/// Forget the changes that were not taken and that `store` has by now: they
/// arrived by another route. Call it before [`snapshot`].
pub fn settle(store: &crate::Db) {
    with(|r| r.settle(|change| change.is_missing_from(store)));
}

/// When something last moved in our own attempt to sync `drive` with the
/// device `node_id` (ms since the epoch). `None` while it did not answer yet,
/// and without an attempt.
pub fn last_moved(drive: &str, node_id: &str) -> Option<i64> {
    let party = Party::device(node_id);
    with(|r| {
        let runs = &r.drives.get(&key(drive))?.runs;
        let ours = |run: &&Active| run.party == party && run.owner == Owner::Us && run.connected;
        runs.iter().filter(ours).map(|run| run.touched).max()
    })
}

/// The live link to the device `node_id` ended: what still ran on it failed.
pub fn link_closed(node_id: &str) {
    let party = Party::device(node_id);
    let now = crate::utils::now();
    with(|r| {
        for drive in r.drives.values_mut() {
            while let Some(i) = drive
                .runs
                .iter()
                .position(|run| run.party == party && run.owner == Owner::Link)
            {
                let run = drive.runs.remove(i);
                drive.fail(run, now);
            }
        }
    });
}

/// Connecting to the server `origin` for `drives` failed. `retrying` says
/// whether that is tried again by itself.
pub fn server_unreachable<'a>(
    drives: impl IntoIterator<Item = &'a String>,
    origin: &str,
    retrying: bool,
) {
    for drive in drives {
        begin(drive, Party::server(origin)).update(|run| run.retrying = retrying);
    }
}

/// The person removed or left `party` (`None`: any server): its attempts and
/// failures say nothing any more.
pub fn forget(kind: Kind, id: Option<&str>) {
    let gone = |p: &Party| p.kind == kind && id.is_none_or(|id| p.id == id);
    with(|r| {
        for drive in r.drives.values_mut() {
            drive.runs.retain(|run| !gone(&run.party));
            drive.failures.retain(|party, _| !gone(party));
            drive.not_taken.retain(|party, _| !gone(party));
        }
    });
}

/// The account signed out: its drives are nobody's business here any more.
pub fn clear() {
    with(|r| {
        r.drives.clear();
        r.missing.clear();
    });
}

/// The drives the account lists that this device does not hold.
pub fn set_missing(drives: Vec<String>) {
    with(|r| r.missing = drives);
}

/// One status per drive that synced, tried to, or is missing here. `known`
/// says what the caller knows about an other side; it is asked without the
/// registry's lock, because its answer may need the locks of the transports,
/// which report here.
pub fn snapshot(known: impl Fn(&str, &Party) -> Known) -> Vec<Status> {
    let mut parties: Vec<(String, String, Party)> = Vec::new();
    with(|r| {
        for (key, drive) in &r.drives {
            let sides = drive.runs.iter().map(|run| &run.party);
            let ended = drive.done.keys().chain(drive.failures.keys());
            for party in sides.chain(ended).chain(drive.not_taken.keys()) {
                parties.push((key.clone(), drive.subject.clone(), party.clone()));
            }
        }
    });
    let known: HashMap<(String, Party), Known> = parties
        .into_iter()
        .map(|(key, drive, party)| {
            let answer = known(&drive, &party);
            ((key, party), answer)
        })
        .collect();
    with(|r| r.snapshot(crate::utils::now(), &known))
}

/// Adds that a device is linked now for each of `drives`, over a transport that
/// does not report here (`sync::webrtc`). Such a link carries all of the drive,
/// so it says more than an exchange with another side that is over, failed or
/// did not start. One that runs, or left something out, says more than the link.
pub fn add_linked(statuses: &mut Vec<Status>, drives: impl IntoIterator<Item = String>) {
    for drive in drives {
        let known = statuses.iter().position(|s| key(&s.drive) == key(&drive));
        let earlier = known.map(|i| &statuses[i]);
        if earlier.is_some_and(|s| s.connected || s.state == State::NotTaken) {
            continue;
        }
        let linked = Status {
            state: State::Connected,
            connected: true,
            last_ok_ms: earlier.and_then(|s| s.last_ok_ms),
            ..Status::waiting(drive)
        };
        match known {
            Some(i) => statuses[i] = linked,
            None => statuses.push(linked),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DRIVE: &str = "did:ad:one";

    fn see(r: &Registry, now: i64) -> Status {
        r.snapshot(now, &HashMap::new()).pop().unwrap()
    }

    fn know(party: &Party, linked: bool, name: &str) -> HashMap<(String, Party), Known> {
        let name = Some(name.to_string());
        HashMap::from([((key(DRIVE), party.clone()), Known { linked, name })])
    }

    /// An attempt of `party` that connected at `at`.
    fn connected(r: &mut Registry, party: &Party, at: i64) -> u64 {
        let id = r.begin(DRIVE, party.clone(), at);
        r.run(id).unwrap().connected = true;
        id
    }

    #[test]
    fn a_dial_connects_counts_and_completes() {
        let mut r = Registry::default();
        let mac = Party::device("mac");
        let id = r.begin(DRIVE, mac.clone(), 0);
        assert_eq!(see(&r, 1).state, State::Connecting);

        let run = r.run(id).unwrap();
        run.connected = true;
        run.expected = Some(300);
        run.received = 120;
        let s = see(&r, 2);
        assert_eq!(
            (s.state, s.received, s.expected),
            (State::Syncing, 120, Some(300))
        );
        assert_eq!(s.last_ok_ms, None);

        r.end(id, true, 10);
        let s = see(&r, 11);
        assert_eq!(
            (s.state, s.last_ok_ms, s.connected),
            (State::Done, Some(10), false)
        );
        assert_eq!(s.party, Some(mac));
    }

    #[test]
    fn a_failure_shows_until_something_succeeds_also_while_dialling_again() {
        let mut r = Registry::default();
        let mac = Party::device("mac");
        let id = r.begin(DRIVE, mac.clone(), 0);
        r.end(id, false, 20);
        assert_eq!(see(&r, 21).state, State::Unreachable);
        let again = r.begin(DRIVE, mac.clone(), 25);
        assert_eq!(see(&r, 26).state, State::Unreachable, "still not reached");
        r.run(again).unwrap().connected = true;
        assert_eq!(see(&r, 27).state, State::Syncing);
        r.end(again, false, 30);
        assert_eq!(see(&r, 31).state, State::Stopped, "connected, not complete");
        let last = connected(&mut r, &mac, 40);
        r.end(last, true, 50);
        assert_eq!(see(&r, 51).state, State::Done);
    }

    #[test]
    fn another_device_that_is_away_does_not_make_a_synced_drive_stuck() {
        let mut r = Registry::default();
        let (mac, old) = (Party::device("mac"), Party::device("old"));
        // Dialled together: the old one times out after the other completed.
        let gone = r.begin(DRIVE, old.clone(), 0);
        let good = connected(&mut r, &mac, 0);
        r.end(good, true, 5);
        r.end(gone, false, 20);
        assert_eq!(see(&r, 21).state, State::Done);

        // A later attempt of the old one, with and without the link to the
        // device that has everything.
        let gone = r.begin(DRIVE, old, 30);
        r.end(gone, false, 50);
        let s = r.snapshot(51, &know(&mac, true, "MacBook")).pop().unwrap();
        assert_eq!((s.state, s.connected), (State::Done, true));
        assert_eq!(s.name.as_deref(), Some("MacBook"));
        let s = see(&r, 51);
        assert_eq!((s.state, s.last_ok_ms), (State::Unreachable, Some(5)));
    }

    #[test]
    fn changes_that_were_not_taken_outrank_a_success_until_they_are_here() {
        let mut r = Registry::default();
        let (mac, server) = (Party::device("mac"), Party::server("https://a.example"));
        let change = |subject: &str| Change {
            subject: subject.into(),
            version: HashMap::from([("1".to_string(), 3)]),
        };
        // An older success with the same device.
        let id = connected(&mut r, &mac, 0);
        r.end(id, true, 5);
        let id = connected(&mut r, &mac, 10);
        r.not_taken(id, vec![change("a"), change("b")], true, 20);
        let s = r.snapshot(21, &know(&mac, true, "MacBook")).pop().unwrap();
        assert_eq!((s.state, s.connect_to_get), (State::NotTaken, true));
        assert_eq!(s.name.as_deref(), Some("MacBook"));

        // A newer one with another side, which may not have them either.
        let id = connected(&mut r, &server, 30);
        assert_eq!(see(&r, 31).state, State::Syncing);
        r.end(id, true, 40);
        assert_eq!(see(&r, 41).state, State::NotTaken);
        r.settle(|c| c.subject == "a");
        assert_eq!(see(&r, 42).state, State::NotTaken, "one is still missing");
        // It turns out to have brought them all.
        r.settle(|_| false);
        let s = see(&r, 43);
        assert_eq!((s.state, s.last_ok_ms), (State::Done, Some(40)));
        assert_eq!(s.party, Some(server));
    }

    #[test]
    fn a_completed_exchange_with_that_device_takes_what_it_had() {
        let mut r = Registry::default();
        let mac = Party::device("mac");
        let id = connected(&mut r, &mac, 0);
        r.end(id, true, 5);
        for counter in [3, 7, 5] {
            let change = Change {
                subject: "a".into(),
                version: HashMap::from([("1".to_string(), counter)]),
            };
            r.change_not_taken(DRIVE, mac.clone(), change, false, 10);
        }
        let left = &r.drives[&key(DRIVE)].not_taken[&mac].changes;
        assert_eq!(left.len(), 1, "one entry per resource");
        assert_eq!(left[0].version["1"], 7);
        let s = see(&r, 11);
        assert_eq!((s.state, s.connect_to_get), (State::NotTaken, false));

        // Failing to reach it changes nothing about that.
        let id = r.begin(DRIVE, mac.clone(), 20);
        r.end(id, false, 25);
        assert_eq!(see(&r, 26).state, State::NotTaken);
        let id = connected(&mut r, &mac, 30);
        r.end(id, true, 40);
        assert_eq!(see(&r, 41).state, State::Done);
    }

    #[test]
    fn a_failure_of_a_device_with_a_name_is_the_one_told() {
        let mut r = Registry::default();
        let mac = Party::device("mac");
        for (party, at) in [(mac.clone(), 1), (Party::device("ghost"), 9)] {
            let id = r.begin(DRIVE, party, at);
            r.end(id, false, at);
        }
        let s = r.snapshot(10, &know(&mac, false, "MacBook")).pop().unwrap();
        assert_eq!((s.party, s.name.as_deref()), (Some(mac), Some("MacBook")));
    }

    #[test]
    fn devices_only_counts_every_side_that_failed() {
        let (mac, old) = (Party::device("mac"), Party::device("old"));
        let server = Party::server("https://a.example");
        // Each side, whether it connected, and whether its attempt ended.
        let seen = |sides: &[(&Party, bool, bool)]| {
            let mut r = Registry::default();
            for (party, connected, ended) in sides {
                let id = r.begin(DRIVE, (*party).clone(), 0);
                r.run(id).unwrap().connected = *connected;
                if *ended {
                    r.end(id, false, 1);
                }
            }
            let known = know(&mac, false, "MacBook");
            let s = r.snapshot(STALLED_MS + 1, &known).pop().unwrap();
            (s.state, s.party.unwrap(), s.devices_only)
        };
        let away = |party: &Party, only| (State::Unreachable, party.clone(), only);

        assert_eq!(seen(&[(&mac, false, true)]), away(&mac, true));
        assert_eq!(seen(&[(&mac, false, false)]), away(&mac, true), "stalled");
        let both = [(&mac, false, true), (&old, false, true)];
        assert_eq!(seen(&both), away(&mac, true));
        assert_eq!(seen(&[(&server, false, true)]), away(&server, false));
        for ended in [true, false] {
            // The server is the one that is told, although the device has a name.
            let with_server = [(&server, false, ended), (&mac, false, true)];
            assert_eq!(seen(&with_server), away(&server, false));
            let with_stopped = [(&mac, false, true), (&old, true, ended)];
            assert_eq!(seen(&with_stopped), away(&mac, false));
        }
        let (state, _, only) = seen(&[(&mac, true, true)]);
        assert_eq!((state, only), (State::Stopped, false));
    }

    #[test]
    fn a_run_that_hears_nothing_is_stopped_and_can_go_on() {
        let mut r = Registry::default();
        let id = connected(&mut r, &Party::server("https://a.example/"), 0);
        assert_eq!(see(&r, STALLED_MS).state, State::Syncing);
        assert_eq!(see(&r, STALLED_MS + 1).state, State::Stopped);
        r.run(id).unwrap().touched = STALLED_MS + 2;
        assert_eq!(see(&r, STALLED_MS + 3).state, State::Syncing);
    }

    #[test]
    fn a_missing_drive_waits_unless_it_is_being_fetched_or_nobody_answers() {
        // The list may spell a drive otherwise.
        let mut r = Registry {
            missing: vec!["atomic:one?at=x".into()],
            ..Default::default()
        };
        assert_eq!(see(&r, 0).state, State::Waiting);
        let id = connected(&mut r, &Party::device("mac"), 0);
        assert_eq!(see(&r, 1).state, State::Syncing);
        r.end(id, false, 2);
        let s = see(&r, 3);
        assert_eq!((s.state, s.party), (State::Waiting, None), "it had nothing");
        let id = r.begin(DRIVE, Party::device("mac"), 4);
        r.end(id, false, 5);
        assert_eq!(see(&r, 6).state, State::Unreachable);
    }

    #[test]
    fn a_linked_device_says_more_than_one_that_is_away() {
        let status = |drive: &str, state, connected| Status {
            state,
            connected,
            ..Status::waiting(drive.into())
        };
        let mut all = vec![
            status("did:ad:away", State::Unreachable, false),
            status("did:ad:earlier", State::Done, false),
            status("did:ad:missing", State::Waiting, false),
            status("did:ad:live", State::Done, true),
            status("did:ad:busy", State::Syncing, true),
            status("did:ad:left-out", State::NotTaken, false),
            status("did:ad:not-linked", State::Unreachable, false),
        ];
        let linked = ["away", "earlier", "missing", "live", "busy", "left-out"];
        // The other spelling, and one nothing was known about.
        let linked = linked.iter().chain(&["new"]).map(|d| format!("atomic:{d}"));
        add_linked(&mut all, linked);
        let states: Vec<State> = all.iter().map(|s| s.state).collect();
        assert_eq!(
            states,
            [
                State::Connected,
                State::Connected,
                State::Connected,
                State::Done,
                State::Syncing,
                State::NotTaken,
                State::Unreachable,
                State::Connected,
            ]
        );
        assert!(all[0].connected);
    }

    // The process-wide registry: a drive of its own per test.
    fn global(drive: &str) -> Option<Status> {
        snapshot(|_, _| Known::default())
            .into_iter()
            .find(|s| s.drive == drive)
    }

    #[test]
    fn dropping_a_run_is_a_failure_and_forgetting_the_device_clears_it() {
        let run = begin("did:ad:dropped", Party::device("dropped-node"));
        run.connected();
        assert_eq!(global("did:ad:dropped").unwrap().state, State::Syncing);
        drop(run);
        assert_eq!(global("did:ad:dropped").unwrap().state, State::Stopped);
        forget(Kind::Device, Some("dropped-node"));
        assert_eq!(global("did:ad:dropped"), None);

        begin("did:ad:dropped", Party::device("dropped-node")).done();
        assert_eq!(global("did:ad:dropped").unwrap().state, State::Done);
    }

    #[test]
    fn a_device_that_dials_us_is_followed_onto_the_live_link() {
        use crate::sync::protocol::{encode_sync_diff, encode_sync_ok, encode_sync_push};
        let (none, drive) = (HashMap::new(), crate::Subject::from("did:ad:served"));
        let pull = ["did:ad:a".to_string(), "did:ad:b".to_string()];
        let diff = encode_sync_diff("did:ad:served", &pull, &[], &[], &none, &HashMap::new());
        let ok = vec![encode_sync_ok("did:ad:served")];
        let push = |last| encode_sync_push("did:ad:served", &[("did:ad:a", b"x")], last);
        let at = || global("did:ad:served").map(|s| (s.state, s.received, s.expected));

        let run = serve(
            Some(&drive),
            "phone",
            Some("Phone"),
            std::slice::from_ref(&diff),
        )
        .unwrap();
        assert_eq!(at(), Some((State::Syncing, 0, Some(2))));
        note_push("phone", &push(false), &ok);
        run.leave_to_the_link();
        assert_eq!(at(), Some((State::Syncing, 1, Some(2))));
        note_push("someone-else", &push(true), &ok);
        assert_eq!(at(), Some((State::Syncing, 1, Some(2))));
        note_push("phone", &push(true), &ok);
        assert_eq!(at(), Some((State::Done, 0, None)));
        assert_eq!(
            global("did:ad:served").unwrap().name.as_deref(),
            Some("Phone")
        );

        let run = serve(Some(&drive), "phone", None, &[diff]).unwrap();
        run.leave_to_the_link();
        link_closed("phone");
        // Within the millisecond the earlier success still counts.
        assert_ne!(global("did:ad:served").unwrap().state, State::Syncing);
        assert!(serve(Some(&drive), "phone", None, &ok).is_none());
        assert_eq!(global("did:ad:served").unwrap().state, State::Done);
    }
}
