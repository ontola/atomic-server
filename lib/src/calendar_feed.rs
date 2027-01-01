//! Calendar feeds: resources with a date, as a calendar that other calendar
//! apps subscribe to (iCalendar, RFC 5545).
//!
//! A `CalendarFeed` lives in its owner's private drive and says which
//! resources are events (`feedSources`, `feedClasses`) and which properties
//! hold their start, end and place (`calendarMapping`). Whoever has its secret
//! link (`feedToken`) gets the calendar, without signing in: calendar apps
//! cannot. The calendar app fetches the link again by itself, so what changes
//! here changes there.
//!
//! - A feed shows what its owner may read **now**. The owner is the one agent
//!   that reads and writes the drive it is in, and signs its settings
//!   ([`sign`], `feedSignature`). Without that signature over exactly these
//!   settings the feed stays closed, whoever wrote them and however they got
//!   here. The agent of the server has no feeds.
//! - What another calendar should not know leaves only its time: everything
//!   from `feedPrivateSources`, and what matches a `private` rule.
//! - A new `feedToken` ends the old link.
//!
//! This module makes the text; `atomic-server` serves it at
//! `/calendar/{feed}/{token}.ics`.

use std::collections::{BTreeSet, HashMap, HashSet};

use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;

use crate::{
    agents::{decode_base64, sign_as, Agent, ForAgent},
    errors::AtomicResult,
    export::rfc3339_from_millis,
    hierarchy,
    identifiers::canonicalize_scheme,
    notify::Notifier,
    storelike::Query,
    urls,
    values::SubResource,
    Db, Resource, Storelike, Subject, Value,
};

pub const CALENDAR_FEED: &str = "https://atomicdata.dev/classes/CalendarFeed";
pub const FEED_TOKEN: &str = "https://atomicdata.dev/properties/feedToken";
pub const FEED_SOURCES: &str = "https://atomicdata.dev/properties/feedSources";
pub const FEED_PRIVATE_SOURCES: &str = "https://atomicdata.dev/properties/feedPrivateSources";
pub const FEED_CLASSES: &str = "https://atomicdata.dev/properties/feedClasses";
pub const CALENDAR_MAPPING: &str = "https://atomicdata.dev/properties/calendarMapping";
pub const FEED_SIGNATURE: &str = "https://atomicdata.dev/properties/feedSignature";

/// A shorter token is no secret, so its feed stays closed.
pub const MIN_TOKEN_LENGTH: usize = 32;

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
/// Events that ended longer ago are left out.
const KEEP_PAST_MS: i64 = 365 * DAY_MS;
const MAX_EVENTS: usize = 2000;
const MAX_SOURCES: usize = 100;
const MAX_CLASSES: usize = 20;
const MAX_PATH: usize = 4;

/// What a feed shows and on which link: what its owner signs.
#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    token: String,
    sources: BTreeSet<String>,
    private_sources: BTreeSet<String>,
    classes: BTreeSet<String>,
    mapping: serde_json::Value,
}

impl Settings {
    pub fn new(
        token: String,
        sources: &[String],
        private_sources: &[String],
        classes: &[String],
        mapping: serde_json::Value,
    ) -> Self {
        let place = |s: &String| key(&Subject::from(s.as_str()).pure_id());
        Self {
            token,
            sources: sources.iter().map(place).collect(),
            private_sources: private_sources.iter().map(place).collect(),
            classes: classes.iter().map(|c| key(c)).collect(),
            mapping,
        }
    }

    fn of(feed: &Resource) -> Option<Self> {
        let mapping = match feed.get(CALENDAR_MAPPING).ok()? {
            Value::Json(j) => j.clone(),
            other => serde_json::from_str(&other.to_string()).ok()?,
        };
        Some(Self::new(
            feed.get(FEED_TOKEN).ok()?.to_string(),
            &feed.get_subjects(FEED_SOURCES),
            &feed.get_subjects(FEED_PRIVATE_SOURCES),
            &feed.get_subjects(FEED_CLASSES),
            mapping,
        ))
    }

    /// The bytes to sign for `feed`. The first line keeps them apart from
    /// everything else an agent signs.
    fn statement(&self, feed: &str) -> AtomicResult<Vec<u8>> {
        let json = serde_jcs::to_string(&serde_json::json!({
            "feed": key(&Subject::from(feed).pure_id()),
            "token": self.token,
            "sources": self.sources,
            "privateSources": self.private_sources,
            "classes": self.classes,
            "mapping": self.mapping,
        }))
        .map_err(|e| format!("Failed to serialize the settings of a feed: {e}"))?;
        Ok(format!("atomic-calendar-feed-v1\n{json}").into_bytes())
    }
}

/// The `feedSignature` with which `agent` opens `feed` with these `settings`.
/// The same settings always give the same signature.
pub async fn sign(agent: &Agent, feed: &str, settings: &Settings) -> AtomicResult<String> {
    sign_as(agent, &settings.statement(feed)?).await
}

/// Which properties make a resource an event, and which events to show.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mapping {
    /// A timestamp, or a date for something that takes the whole day.
    start: String,
    end: Option<String>,
    location: Option<String>,
    description: Option<String>,
    /// How long an event without an end takes.
    #[serde(default = "default_minutes")]
    default_minutes: i64,
    /// Only events that match one of these; all of them without.
    include: Option<Vec<Rule>>,
    /// Events that match one of these leave only their time.
    #[serde(default)]
    private: Vec<Rule>,
    /// What an event is called that leaves only its time.
    #[serde(default = "private_title")]
    private_title: String,
    /// Events that match one of these are cancelled.
    #[serde(default)]
    cancelled: Vec<Rule>,
}

fn default_minutes() -> i64 {
    60
}

fn private_title() -> String {
    "Busy".into()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
enum Rule {
    /// One of `values` is at the end of `path`: a property of the event, or
    /// of what the property before it links to.
    Path {
        path: Vec<String>,
        values: Vec<String>,
    },
    /// `property` of the resource `listed_in` links to the event.
    #[serde(rename_all = "camelCase")]
    Listed { listed_in: String, property: String },
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Match {
    Yes,
    No,
    /// It depends on something that is not here or that the owner may not
    /// read.
    Unknown,
}

#[derive(Debug, Clone, PartialEq)]
enum When {
    At(i64),
    /// `YYYY-MM-DD`.
    Day(String),
}

/// The calendar of `feed` for whoever has its `token`; `None` when there is
/// no such feed, the token is not its token, or it has no [`feed_owner`].
pub async fn render(store: &Db, feed: &str, token: &str, now: i64) -> Option<String> {
    // Only what is stored here: a made-up id must not start a fetch.
    let feed = store.get_resource_shallow(&Subject::from(feed)).ok()?;
    if !feed
        .get_subjects(urls::IS_A)
        .iter()
        .any(|c| c == CALENDAR_FEED)
    {
        return None;
    }
    let settings = Settings::of(&feed)?;
    if settings.token.len() < MIN_TOKEN_LENGTH || !same(settings.token.as_bytes(), token.as_bytes())
    {
        return None;
    }
    let owner = feed_owner(store, &feed, &settings).await?;
    let mapping: Mapping = serde_json::from_value(settings.mapping.clone()).ok()?;
    let name = feed
        .get(urls::NAME)
        .map(|n| n.to_string())
        .unwrap_or_default();
    let mut reader = Reader {
        store,
        agent: ForAgent::AgentSubject(Subject::from(owner)),
        seen: HashMap::new(),
    };

    let private = &settings.private_sources;
    let drives = settings.sources.union(private).take(MAX_SOURCES);

    let mut events = Vec::new();
    let mut done = HashSet::new();
    for drive in drives {
        for class in settings.classes.iter().take(MAX_CLASSES) {
            for r in reader.events_in(drive, class).await {
                if !done.insert(key(r.get_subject().as_str())) {
                    continue;
                }
                let hide = private.contains(drive);
                if let Some(e) = reader.event(&mapping, &r, hide, now).await {
                    events.push(e);
                }
            }
        }
    }
    // The latest when there are too many, and always in the same order, so an
    // unchanged calendar is the same text.
    events.sort_by(|a, b| (&b.0, &b.1).cmp(&(&a.0, &a.1)));
    events.truncate(MAX_EVENTS);
    events.reverse();

    let mut lines = vec![
        "BEGIN:VCALENDAR".to_string(),
        "VERSION:2.0".into(),
        "PRODID:-//Atomic Data//Calendar feed//EN".into(),
        "CALSCALE:GREGORIAN".into(),
        "METHOD:PUBLISH".into(),
        format!("X-WR-CALNAME:{}", escape(&name)),
        // How often to look again, for the apps that listen to it.
        "REFRESH-INTERVAL;VALUE=DURATION:PT1H".into(),
        "X-PUBLISHED-TTL:PT1H".into(),
    ];
    lines.extend(events.into_iter().flat_map(|(_, _, e)| e));
    lines.push("END:VCALENDAR".into());
    Some(lines.iter().map(|l| fold(l) + "\r\n").collect())
}

/// The agent whose calendar `feed` is. Rights do not say so, because others
/// can give them, and neither does who made or changed it: the agent has to
/// have signed these very settings.
async fn feed_owner(store: &Db, feed: &Resource, settings: &Settings) -> Option<String> {
    let owner = Notifier::new(store.clone()).owner_of(feed).await?;
    // It may read everything here, which is not what anyone wants in a link.
    let server = store.get_default_agent().ok()?.subject;
    if store.normalize_subject(&server) == owner {
        return None;
    }
    let agent = Subject::from(owner.as_str());
    let public_key: [u8; 32] = decode_base64(agent.agent_public_key()?)
        .ok()?
        .try_into()
        .ok()?;
    let signature: [u8; 64] = decode_base64(&feed.get(FEED_SIGNATURE).ok()?.to_string())
        .ok()?
        .try_into()
        .ok()?;
    let statement = settings.statement(feed.get_subject().as_str()).ok()?;
    VerifyingKey::from_bytes(&public_key)
        .ok()?
        .verify_strict(&statement, &Signature::from_bytes(&signature))
        .ok()?;
    Some(owner)
}

/// Reads as the owner of the feed, each linked resource once.
struct Reader<'a> {
    store: &'a Db,
    agent: ForAgent,
    seen: HashMap<String, Option<Resource>>,
}

impl Reader<'_> {
    async fn events_in(&self, drive: &str, class: &str) -> Vec<Resource> {
        let mut q = Query::new_class(class);
        q.for_agent = self.agent.clone();
        q.drive = Some(Subject::from(drive));
        q.exclude_trashed = true;
        let Ok(found) = self.store.query(&q).await else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for s in found.subjects {
            // As stored, and checked again: this leaves the server.
            let Ok(r) = self.store.get_resource_shallow(&s) else {
                continue;
            };
            if hierarchy::check_read(self.store, &r, &self.agent)
                .await
                .is_ok()
            {
                out.push(r);
            }
        }
        out
    }

    async fn linked(&mut self, subject: &str) -> Option<Resource> {
        let k = key(subject);
        if let Some(r) = self.seen.get(&k) {
            return r.clone();
        }
        let found = match self.store.get_resource_shallow(&Subject::from(subject)) {
            Ok(r) => hierarchy::check_read(self.store, &r, &self.agent)
                .await
                .is_ok()
                .then_some(r),
            Err(_) => None,
        };
        self.seen.insert(k, found.clone());
        found
    }

    async fn matches(&mut self, rule: &Rule, event: &Resource) -> Match {
        match rule {
            Rule::Listed {
                listed_in,
                property,
            } => {
                let Some(list) = self.linked(listed_in).await else {
                    return Match::Unknown;
                };
                let me = key(event.get_subject().as_str());
                let listed = texts(&list, property).iter().any(|s| key(s) == me);
                if listed {
                    Match::Yes
                } else {
                    Match::No
                }
            }
            Rule::Path { path, values } => {
                let Some((last, links)) = path.split_last() else {
                    return Match::Unknown;
                };
                if path.len() > MAX_PATH {
                    return Match::Unknown;
                }
                let mut at = vec![event.clone()];
                let mut missing = false;
                for property in links {
                    let mut next = Vec::new();
                    for subject in at.iter().flat_map(|r| texts(r, property)) {
                        match self.linked(&subject).await {
                            Some(r) => next.push(r),
                            None => missing = true,
                        }
                    }
                    at = next;
                }
                let wanted: HashSet<String> = values.iter().map(|v| key(v)).collect();
                if at
                    .iter()
                    .flat_map(|r| texts(r, last))
                    .any(|v| wanted.contains(&key(&v)))
                {
                    Match::Yes
                } else if missing {
                    Match::Unknown
                } else {
                    Match::No
                }
            }
        }
    }

    /// The lines of one event, with what it is sorted by.
    async fn event(
        &mut self,
        mapping: &Mapping,
        r: &Resource,
        mut hide: bool,
        now: i64,
    ) -> Option<(String, String, Vec<String>)> {
        let start = when(r, &mapping.start)?;
        if let Some(include) = &mapping.include {
            let mut wanted = false;
            for rule in include {
                if self.matches(rule, r).await == Match::Yes {
                    wanted = true;
                    break;
                }
            }
            if !wanted {
                return None;
            }
        }
        for rule in &mapping.private {
            if hide {
                break;
            }
            // Not sure is private too.
            hide = self.matches(rule, r).await != Match::No;
        }
        let mut cancelled = false;
        for rule in &mapping.cancelled {
            cancelled = cancelled || self.matches(rule, r).await == Match::Yes;
        }

        let end = mapping.end.as_deref().and_then(|p| when(r, p));
        let (sort, dates) = dates(&start, end.as_ref(), mapping.default_minutes, now)?;
        let changed = self.changed_at(r).unwrap_or(now);
        let subject = r.get_subject().pure_id();
        let title = if hide {
            mapping.private_title.clone()
        } else {
            text(r, urls::NAME).unwrap_or_default()
        };
        let mut lines = vec![
            "BEGIN:VEVENT".to_string(),
            format!("UID:{}", escape(&subject)),
            format!("DTSTAMP:{}", utc(changed)?),
            // Later is higher, and it fits the 32 bits calendar apps keep.
            format!("SEQUENCE:{}", changed.max(0) / 60_000),
        ];
        lines.extend(dates);
        lines.push(format!("SUMMARY:{}", escape(&title)));
        if !hide {
            for (name, property) in [
                ("LOCATION", &mapping.location),
                ("DESCRIPTION", &mapping.description),
            ] {
                if let Some(t) = property.as_deref().and_then(|p| text(r, p)) {
                    lines.push(format!("{name}:{}", escape(&t)));
                }
            }
        }
        lines.push(format!(
            "STATUS:{}",
            if cancelled { "CANCELLED" } else { "CONFIRMED" }
        ));
        if cancelled {
            // Some apps show a cancelled event as any other; at least the
            // time counts as free.
            lines.push("TRANSP:TRANSPARENT".into());
        }
        lines.push("END:VEVENT".into());
        Some((sort, subject, lines))
    }

    /// When the last commit on `r` was made, if this store has it.
    fn changed_at(&self, r: &Resource) -> Option<i64> {
        let commit = r.get(urls::LAST_COMMIT).ok()?.to_string();
        let commit = self
            .store
            .get_resource_shallow(&Subject::from(commit))
            .ok()?;
        millis(commit.get(urls::CREATED_AT).ok()?)
    }
}

/// The drives in `property`, in one spelling.
/// A subject or value in one spelling, to compare.
fn key(s: &str) -> String {
    canonicalize_scheme(s)
}

/// Whether `a` and `b` are the same, in a time that does not say where they
/// differ.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

fn text(r: &Resource, property: &str) -> Option<String> {
    let t = r.get(property).ok()?.to_string();
    (!t.trim().is_empty()).then_some(t)
}

/// Every value of `property`, one for each item of a list.
fn texts(r: &Resource, property: &str) -> Vec<String> {
    match r.get(property) {
        Ok(Value::ResourceArray(items)) => items
            .iter()
            .filter_map(|i| match i {
                SubResource::Subject(s) => Some(s.to_string()),
                SubResource::Nested(_) => None,
            })
            .collect(),
        Ok(Value::Json(serde_json::Value::Array(items))) => items
            .iter()
            .filter_map(|i| i.as_str().map(str::to_string))
            .collect(),
        Ok(v) => vec![v.to_string()],
        Err(_) => Vec::new(),
    }
}

fn millis(v: &Value) -> Option<i64> {
    match v {
        // An Integer when it came from an app without the property's schema.
        Value::Timestamp(t) | Value::Integer(t) => Some(*t),
        _ => None,
    }
}

fn when(r: &Resource, property: &str) -> Option<When> {
    when_of(r.get(property).ok()?)
}

fn when_of(value: &Value) -> Option<When> {
    match value {
        Value::Date(d) | Value::String(d) => day_start(d)
            .map(|_| When::Day(d.clone()))
            // `event-v1` keeps a start as a string, so its offset stays.
            .or_else(|| instant(d).map(When::At)),
        v => millis(v).map(When::At),
    }
}

/// Milliseconds since the epoch of an RFC 3339 date-time with its offset,
/// such as `2026-12-19T18:00:00+01:00`. Without an offset it is no instant.
fn instant(text: &str) -> Option<i64> {
    let digits = |s: &str, len: usize| -> Option<i64> {
        (s.len() == len && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse().ok())
            .flatten()
    };
    let day = day_start(text.get(..10)?)?;
    let rest = text.get(10..)?;
    let rest = rest
        .strip_prefix(['T', 't', ' '])
        .filter(|r| r.is_ascii())?;
    let zone = rest.find(['Z', 'z', '+', '-'])?;
    let (time, offset) = rest.split_at(zone);
    let (clock, fraction) = match time.split_once('.') {
        Some((clock, fraction)) => (clock, Some(fraction)),
        None => (time, None),
    };
    let mut parts = clock.split(':');
    let (h, m, s) = (
        digits(parts.next()?, 2)?,
        digits(parts.next()?, 2)?,
        digits(parts.next()?, 2)?,
    );
    // 60 is a leap second.
    if parts.next().is_some() || h > 23 || m > 59 || s > 60 {
        return None;
    }
    let ms = match fraction {
        None => 0,
        Some(f) if !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => {
            format!("{:0<3}", &f[..f.len().min(3)]).parse().ok()?
        }
        Some(_) => return None,
    };
    let offset_minutes = match offset {
        "Z" | "z" => 0,
        _ => {
            let sign = if offset.starts_with('-') { -1 } else { 1 };
            let (oh, om) = offset.get(1..)?.split_once(':')?;
            let (oh, om) = (digits(oh, 2)?, digits(om, 2)?);
            if oh > 23 || om > 59 {
                return None;
            }
            sign * (oh * 60 + om)
        }
    };
    Some(day + ((h * 60 + m) * 60 + s) * 1000 + ms - offset_minutes * 60_000)
}

/// Midnight UTC of a `YYYY-MM-DD`.
fn day_start(day: &str) -> Option<i64> {
    let mut parts = day.split('-');
    let (y, m, d) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || (y.len(), m.len(), d.len()) != (4, 2, 2) {
        return None;
    }
    let (y, m, d): (i64, i64, i64) = (y.parse().ok()?, m.parse().ok()?, d.parse().ok()?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Days since 1970-01-01, the other way around from `rfc3339_from_millis`.
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468) * DAY_MS)
}

fn compact_day(day: &str) -> String {
    day.replace('-', "")
}

/// The DTSTART and DTEND lines and what to sort by; `None` for what ended too
/// long ago.
fn dates(
    start: &When,
    end: Option<&When>,
    default_minutes: i64,
    now: i64,
) -> Option<(String, Vec<String>)> {
    let kept = |end: i64| (end >= now - KEEP_PAST_MS).then_some(());
    match start {
        When::At(at) => {
            let until = match end {
                Some(When::At(e)) if e > at => *e,
                _ => at.checked_add(default_minutes.clamp(1, 7 * 24 * 60) * 60_000)?,
            };
            kept(until)?;
            let from = utc(*at)?;
            Some((
                from.clone(),
                vec![format!("DTSTART:{from}"), format!("DTEND:{}", utc(until)?)],
            ))
        }
        When::Day(day) => {
            let last = match end {
                Some(When::Day(e)) if e > day => e,
                _ => day,
            };
            // The end of a whole day is the day after it.
            let after = day_start(last)? + DAY_MS;
            kept(after)?;
            let from = compact_day(day);
            Some((
                from.clone(),
                vec![
                    format!("DTSTART;VALUE=DATE:{from}"),
                    format!("DTEND;VALUE=DATE:{}", &utc(after)?[..8]),
                ],
            ))
        }
    }
}

/// `20270304T190000Z`.
fn utc(ms: i64) -> Option<String> {
    let iso = rfc3339_from_millis(ms)?;
    Some(iso.get(..19)?.replace(['-', ':'], "") + "Z")
}

fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.replace("\r\n", "\n").chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            ';' => out.push_str("\\;"),
            ',' => out.push_str("\\,"),
            '\n' | '\r' => out.push_str("\\n"),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// A line is at most 75 bytes; the rest goes on, after a space.
fn fold(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut bytes = 0;
    for c in line.chars() {
        if bytes + c.len_utf8() > 75 {
            out.push_str("\r\n ");
            bytes = 1;
        }
        out.push(c);
        bytes += c.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests;
