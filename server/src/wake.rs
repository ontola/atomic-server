//! Wakes phones when something arrived for their person.
//!
//! A commit or a synced state that can be news
//! ([`atomic_lib::host::wake`]) becomes `{"wake":"sync"}` to each device its
//! recipients registered ([`crate::push_devices`]). It says nothing about what
//! happened: the app syncs, and decides itself what to show.
//!
//! The write path only looks at the commit in hand and queues it; one task
//! does the rest. An agent gets the first wake-up at once and then at most one
//! per [`APART`], the last of them after the last change.
//!
//! The same task keeps what was shared with whom ([`atomic_lib::host::shares`]),
//! also when nobody has a device here: that is work for off the write path too.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use atomic_lib::{
    agents::agent_key,
    commit::CommitResponse,
    db::{write_log::LagCursor, DbEvent},
    host::{
        shares::{self, Grant},
        wake::{recipients, Change, Seen},
    },
    Db,
};
use tokio::{
    sync::{broadcast::error::RecvError, mpsc},
    time::Instant,
};

use crate::{appstate::AppState, push_devices::PushDevices, rate_limit::WriteRateLimiter};

/// The whole message.
const BODY: &str = r#"{"wake":"sync"}"#;

/// The least time between two wake-ups of one agent.
const APART: Duration = Duration::from_secs(10);

/// Requests to push services at the same time.
const SENDING: usize = 64;

/// How often lists of shares that are all too old are dropped.
const TIDY: Duration = Duration::from_secs(24 * 60 * 60);

/// How many changes wait at most. One more is dropped: a wake-up is a hint, a
/// phone also looks by itself every 15 minutes. A share that is dropped is told
/// nowhere; the right is given all the same.
const QUEUE: usize = 10_000;

/// Wake-up requests one host gets per minute; the rest is dropped. A push
/// service for some fifty people who are talking all the time.
const PER_HOST: u32 = 300;

/// The same for a push gateway of our own ([`crate::push_gateway`]), which
/// serves everyone. It takes as many from one server.
const PER_GATEWAY: u32 = 3000;

/// The gateway the Atomic app registers by default (`push_config.dart`).
const APP_GATEWAY: &str = "https://node1.atomic.place";

enum Job {
    Change(Change),
    /// Rights that were given: to keep, and to wake for.
    Shared(Grant),
    /// Something else that is news for the agent with this key.
    Agent(String),
}

/// The registered devices and the queue to wake them.
pub struct Wakes {
    pub devices: PushDevices,
    jobs: mpsc::Sender<Job>,
    waiting: Mutex<Option<mpsc::Receiver<Job>>>,
}

impl Wakes {
    pub fn new(devices: PushDevices) -> Self {
        let (jobs, waiting) = mpsc::channel(QUEUE);
        Self {
            devices,
            jobs,
            waiting: Mutex::new(Some(waiting)),
        }
    }

    /// Called for every applied commit.
    pub fn commit(&self, response: &CommitResponse) {
        if let Some(grant) = Grant::from_commit(response) {
            self.queue(Job::Shared(grant));
        }
        if self.devices.is_empty() {
            return;
        }
        if let Some(change) = Change::from_commit(response) {
            self.queue(Job::Change(change));
        }
    }

    /// Never waits: this is on the write path.
    fn queue(&self, job: Job) {
        if self.jobs.try_send(job).is_err() {
            tracing::debug!("wake-ups: the queue is full");
        }
    }

    /// Wakes the devices of `agent`, if there are any.
    pub fn agent(&self, agent: &str) {
        if let Some(key) = agent_key(agent).filter(|key| self.devices.has(key)) {
            self.queue(Job::Agent(key));
        }
    }

    /// Whether `endpoint` is a registered device of `agent`.
    pub fn is_device(&self, agent: &str, endpoint: &str) -> bool {
        agent_key(agent).is_some_and(|key| {
            self.devices
                .endpoints(&key)
                .iter()
                .any(|known| known == endpoint)
        })
    }
}

/// When each agent was, or will be, woken last.
#[derive(Default)]
struct Pace(HashMap<String, Instant>);

impl Pace {
    /// When to wake `agent` for something that happened `now`. `None` when a
    /// wake-up that is still to come covers it.
    fn next(&mut self, agent: &str, now: Instant) -> Option<Instant> {
        let at = match self.0.get(agent) {
            Some(last) if *last > now => return None,
            Some(last) => now.max(*last + APART),
            None => now,
        };
        if self.0.len() > 1000 {
            self.0.retain(|_, last| *last + APART > now);
        }
        self.0.insert(agent.to_string(), at);
        Some(at)
    }
}

/// Bounds the number of wake requests per host.
struct Hosts {
    /// Push gateways that get [`PER_GATEWAY`]: of the app, of this server and
    /// the one its operator configured.
    gateways: Vec<url::Origin>,
    limiter: WriteRateLimiter,
}

impl Hosts {
    fn new(own_origin: &str, private_origin: Option<&url::Url>) -> Self {
        let known = [APP_GATEWAY, own_origin].map(|o| url::Url::parse(o).ok());
        let gateways = known.iter().flatten().chain(private_origin);
        Self {
            gateways: gateways.map(url::Url::origin).collect(),
            limiter: WriteRateLimiter::new(PER_GATEWAY, PER_HOST),
        }
    }

    /// Whether one more request may go to the host of `endpoint` now.
    fn allow(&self, endpoint: &str) -> bool {
        let Ok(url) = url::Url::parse(endpoint) else {
            return false;
        };
        let is_gateway = self.gateways.contains(&url.origin());
        let host = url.host_str().unwrap_or_default();
        self.limiter.check(host, !is_gateway).is_ok()
    }
}

/// Queues what a sync writes: no commit announces it.
async fn watch_syncs(store: Db, wakes: Arc<Wakes>) {
    let mut events = store.subscribe_events();
    let mut lag = LagCursor::new(&store);
    let queue = |subject| {
        if !wakes.devices.is_empty() {
            wakes.queue(Job::Change(Change::from_replica(subject)));
        }
    };
    loop {
        if events.is_empty() {
            lag.caught_up(&store);
        }
        match events.recv().await {
            Ok(DbEvent::Changed {
                subject,
                from_commit: false,
                ..
            }) => queue(subject),
            Ok(_) => {}
            Err(RecvError::Lagged(skipped)) => lag
                .missed(&store, skipped, "The wake-up queue")
                .into_iter()
                .for_each(&queue),
            Err(RecvError::Closed) => return,
        }
    }
}

/// Starts the queue. Does nothing the second time.
pub fn spawn(appstate: AppState) {
    let waiting = appstate.wakes.waiting.lock();
    let Some(mut jobs) = waiting.unwrap_or_else(|e| e.into_inner()).take() else {
        return;
    };
    let wakes = appstate.wakes.clone();
    let store = appstate.store.clone();
    let private_origin = appstate.config.opts.notify_private_push_origin.clone();
    let own_origin = appstate.config.get_origin();
    let hosts = Arc::new(Hosts::new(&own_origin, private_origin.as_ref()));
    actix_web::rt::spawn(watch_syncs(store.clone(), wakes.clone()));
    actix_web::rt::spawn(async move {
        let sending = Arc::new(tokio::sync::Semaphore::new(SENDING));
        let mut pace = Pace::default();
        let mut seen = Seen::default();
        let mut tidied: Option<Instant> = None;
        while let Some(job) = jobs.recv().await {
            let agents = match job {
                Job::Agent(key) => vec![key],
                Job::Shared(grant) => {
                    if tidied.is_none_or(|at| at.elapsed() > TIDY) {
                        tidied = Some(Instant::now());
                        if let Err(e) = shares::forget_old(&store, atomic_lib::utils::now()) {
                            tracing::error!("old shares are not dropped: {e}");
                        }
                    }
                    match shares::record(&store, &grant).await {
                        Ok(mut told) => {
                            told.retain(|key| wakes.devices.has(key));
                            told
                        }
                        Err(e) => {
                            tracing::error!("a share is not kept: {e}");
                            continue;
                        }
                    }
                }
                Job::Change(change) => {
                    let (store, wakes) = (store.clone(), wakes.clone());
                    let runtime = tokio::runtime::Handle::current();
                    // Reading a chat page and its history is work.
                    let looked = tokio::task::spawn_blocking(move || {
                        let has_device = |key: &str| wakes.devices.has(key);
                        let now = atomic_lib::utils::now();
                        let found = runtime.block_on(recipients(
                            &store,
                            &change,
                            &has_device,
                            &mut seen,
                            now,
                        ));
                        (found, seen)
                    })
                    .await;
                    match looked {
                        Ok((found, kept)) => {
                            seen = kept;
                            found.into_iter().collect()
                        }
                        Err(_) => {
                            tracing::error!("wake-ups: looking at a change failed");
                            seen = Seen::default();
                            continue;
                        }
                    }
                }
            };
            for agent in agents {
                if let Some(at) = pace.next(&agent, Instant::now()) {
                    let wakes = wakes.clone();
                    let sending = sending.clone();
                    let private_origin = private_origin.clone();
                    let hosts = hosts.clone();
                    actix_web::rt::spawn(async move {
                        tokio::time::sleep_until(at).await;
                        for endpoint in wakes.devices.endpoints(&agent) {
                            if !hosts.allow(&endpoint) {
                                tracing::debug!("wake-ups: a push service has enough for now");
                                continue;
                            }
                            let (wakes, sending) = (wakes.clone(), sending.clone());
                            let (agent, origin) = (agent.clone(), private_origin.clone());
                            actix_web::rt::spawn(async move {
                                let _one = sending.acquire().await;
                                wake(&wakes.devices, &agent, &endpoint, origin.as_ref()).await;
                            });
                        }
                    });
                }
            }
        }
    });
}

/// Sends one wake-up, and forgets a device its push service no longer knows.
/// Errors are logged without their text: it holds the endpoint.
async fn wake(
    devices: &PushDevices,
    agent: &str,
    endpoint: &str,
    private_origin: Option<&url::Url>,
) {
    let Ok(request) = atomic_lib::client::helpers::notification_post(endpoint, private_origin)
    else {
        tracing::warn!("wake-ups: rejected a push endpoint");
        return;
    };
    let response = request
        .header("content-type", "application/json")
        .body(BODY)
        .send()
        .await;
    match response.map(|r| r.status().as_u16()) {
        Ok(200..=299) => {}
        Ok(404 | 410) => {
            if devices.unregister(agent, endpoint).is_err() {
                tracing::warn!("wake-ups: could not forget a device");
            }
        }
        Ok(status) => tracing::warn!("wake-ups: a push service answered {status}"),
        Err(_) => tracing::warn!("wake-ups: a push service could not be reached"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_goes_at_once_and_the_rest_together() {
        let mut pace = Pace::default();
        let start = Instant::now();
        let after = |secs| start + Duration::from_secs(secs);
        assert_eq!(pace.next("a", start), Some(start));
        assert_eq!(pace.next("a", after(1)), Some(after(10)));
        assert_eq!(pace.next("a", after(2)), None);
        assert_eq!(pace.next("b", after(2)), Some(after(2)));
        // After the trailing one went out, again ten seconds later.
        assert_eq!(pace.next("a", after(11)), Some(after(20)));
        assert_eq!(pace.next("a", after(60)), Some(after(60)));
    }

    #[test]
    fn the_number_of_wake_requests_per_host_is_bounded() {
        let hosts = Hosts::new("https://my.example", None);
        let allowed = |endpoint: &str| (0..1000).filter(|_| hosts.allow(endpoint)).count();
        // A few more can be allowed while this runs.
        assert!((300..400).contains(&allowed("https://push.example/a")));
        assert!(allowed("https://push.example/b") < 100, "the same host");
        assert!(allowed("https://other.example/a") >= 300);
        for gateway in [APP_GATEWAY, "https://my.example"] {
            assert_eq!(allowed(&format!("{gateway}/push/fcm/token")), 1000);
        }
    }

    #[tokio::test]
    async fn a_full_queue_drops_the_rest() {
        let store = Db::init_redb(None).await.unwrap();
        let wakes = Wakes::new(PushDevices::open(store).unwrap());
        for _ in 0..QUEUE + 5 {
            wakes.queue(Job::Agent("a".into()));
        }
        let mut waiting = wakes.waiting.lock().unwrap().take().unwrap();
        assert_eq!(waiting.len(), QUEUE);
        // There is room again.
        waiting.try_recv().unwrap();
        wakes.queue(Job::Agent("a".into()));
        assert_eq!(waiting.len(), QUEUE);
    }

    #[test]
    fn a_wake_up_says_nothing() {
        let body: serde_json::Value = serde_json::from_str(BODY).unwrap();
        assert_eq!(body, serde_json::json!({ "wake": "sync" }));
    }
}
