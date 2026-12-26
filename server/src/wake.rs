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

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use atomic_lib::{
    agents::agent_key,
    commit::CommitResponse,
    db::{write_log::LagCursor, DbEvent},
    host::wake::{recipients, Change, Seen},
    Db,
};
use tokio::{
    sync::{broadcast::error::RecvError, mpsc},
    time::Instant,
};

use crate::{appstate::AppState, push_devices::PushDevices};

/// The whole message.
const BODY: &str = r#"{"wake":"sync"}"#;

/// The least time between two wake-ups of one agent.
const APART: Duration = Duration::from_secs(10);

/// Requests to push services at the same time.
const SENDING: usize = 64;

enum Job {
    Change(Change),
    /// Something else that is news for the agent with this key.
    Agent(String),
}

/// The registered devices and the queue to wake them.
pub struct Wakes {
    pub devices: PushDevices,
    jobs: mpsc::UnboundedSender<Job>,
    waiting: Mutex<Option<mpsc::UnboundedReceiver<Job>>>,
}

impl Wakes {
    pub fn new(devices: PushDevices) -> Self {
        let (jobs, waiting) = mpsc::unbounded_channel();
        Self {
            devices,
            jobs,
            waiting: Mutex::new(Some(waiting)),
        }
    }

    /// Called for every applied commit.
    pub fn commit(&self, response: &CommitResponse) {
        if self.devices.is_empty() {
            return;
        }
        if let Some(change) = Change::from_commit(response) {
            let _ = self.jobs.send(Job::Change(change));
        }
    }

    /// Wakes the devices of `agent`, if there are any.
    pub fn agent(&self, agent: &str) {
        if let Some(key) = agent_key(agent).filter(|key| self.devices.has(key)) {
            let _ = self.jobs.send(Job::Agent(key));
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

/// Queues what a sync writes: no commit announces it.
async fn watch_syncs(store: Db, wakes: Arc<Wakes>) {
    let mut events = store.subscribe_events();
    let mut lag = LagCursor::new(&store);
    let queue = |subject| {
        if !wakes.devices.is_empty() {
            let _ = wakes.jobs.send(Job::Change(Change::from_replica(subject)));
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
    actix_web::rt::spawn(watch_syncs(store.clone(), wakes.clone()));
    actix_web::rt::spawn(async move {
        let sending = Arc::new(tokio::sync::Semaphore::new(SENDING));
        let mut pace = Pace::default();
        let mut seen = Seen::default();
        while let Some(job) = jobs.recv().await {
            let agents = match job {
                Job::Agent(key) => vec![key],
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
                    actix_web::rt::spawn(async move {
                        tokio::time::sleep_until(at).await;
                        for endpoint in wakes.devices.endpoints(&agent) {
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
    fn a_wake_up_says_nothing() {
        let body: serde_json::Value = serde_json::from_str(BODY).unwrap();
        assert_eq!(body, serde_json::json!({ "wake": "sync" }));
    }
}
