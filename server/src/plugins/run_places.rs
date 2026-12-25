//! How many runs of plugins' JavaScript work at the same time on this server
//! (`--plugin-runs-at-once`), counted over everything that starts one.
//!
//! Lock order: take a place before any lock that a running plugin may wait
//! for, such as `actions:*` and `plugin-sync/*` (`Db::lock_plugin`). Someone
//! who holds such a lock and then waits for a place can wait for a run that
//! waits for the lock. The locks of the unattended workers (`EXECUTION_LOCK`,
//! `trigger-delivery`, `sync-worker:*`, a background slot) come before the
//! place, so nothing that holds a place may wait for those.

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use tokio::sync::{Semaphore, SemaphorePermit};

use crate::errors::{AppErrorType, AtomicServerError, AtomicServerResult};

/// How long a request waits for a place before it is told to try again.
const REQUEST_WAIT: Duration = Duration::from_secs(10);
/// How long a run without a host waits. Each takes seconds at most, so this is
/// for a server on which many come at once.
const WITHOUT_HOST_WAIT: Duration = Duration::from_secs(60);

/// Who asks for a place.
#[derive(Clone, Copy, PartialEq)]
enum For {
    /// Someone waits for the answer, and can try again.
    Request,
    /// Nobody does: a schedule, trigger, sync or background run.
    Unattended,
}

#[derive(Default)]
struct Taken {
    total: usize,
    requests: usize,
    by_drive: HashMap<String, usize>,
}

pub struct Places {
    most: usize,
    /// What one drive may hold, and what requests may hold together: all but
    /// one, unless there is only one.
    share: usize,
    taken: Mutex<Taken>,
    freed: tokio::sync::Notify,
}

/// One run's place; given back when dropped.
pub struct Place {
    places: Arc<Places>,
    drive: String,
    who: For,
}

impl Places {
    fn new(most: usize) -> Arc<Self> {
        Self::with_share(most.max(1), most.saturating_sub(1).max(1))
    }

    fn with_share(most: usize, share: usize) -> Arc<Self> {
        Arc::new(Self {
            most,
            share,
            taken: Mutex::default(),
            freed: tokio::sync::Notify::new(),
        })
    }

    fn try_take(self: &Arc<Self>, drive: &str, who: For) -> Option<Place> {
        let mut taken = self.taken.lock().unwrap_or_else(|e| e.into_inner());
        let of_drive = taken.by_drive.get(drive).copied().unwrap_or(0);
        let request = usize::from(who == For::Request);
        if taken.total >= self.most
            || of_drive >= self.share
            || (who == For::Request && taken.requests >= self.share)
        {
            return None;
        }
        taken.total += 1;
        taken.requests += request;
        taken.by_drive.insert(drive.to_string(), of_drive + 1);
        Some(Place {
            places: self.clone(),
            drive: drive.to_string(),
            who,
        })
    }

    async fn take(self: &Arc<Self>, drive: &str, who: For) -> Place {
        let drive = atomic_lib::db::drive_events::pure(drive);
        loop {
            // Made before looking: it hears of every place that is given back
            // from here on, also before it is first polled.
            let freed = self.freed.notified();
            if let Some(place) = self.try_take(&drive, who) {
                return place;
            }
            freed.await;
        }
    }

    async fn take_within(
        self: &Arc<Self>,
        drive: &str,
        wait: Duration,
    ) -> AtomicServerResult<Place> {
        tokio::time::timeout(wait, self.take(drive, For::Request))
            .await
            .map_err(|_| busy())
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut taken = self.places.taken.lock().unwrap_or_else(|e| e.into_inner());
        taken.total -= 1;
        taken.requests -= usize::from(self.who == For::Request);
        if let Some(of_drive) = taken.by_drive.get_mut(&self.drive) {
            *of_drive -= 1;
            if *of_drive == 0 {
                taken.by_drive.remove(&self.drive);
            }
        }
        drop(taken);
        // Everyone, not one: who is woken may be of a drive that has its share.
        self.places.freed.notify_waiters();
    }
}

fn places() -> &'static Arc<Places> {
    static PLACES: LazyLock<Arc<Places>> = LazyLock::new(|| {
        // Tests share the process and run next to each other, more of them on
        // a larger machine; they must not wait for one another's places. What
        // the limit does is tested on `Places` of their own.
        if cfg!(test) {
            Places::with_share(1024, 256)
        } else {
            Places::new(super::js_runtime::settings().runs_at_once)
        }
    });
    &PLACES
}

/// A place for work of `drive` nobody waits for. Waits as long as it takes:
/// such work never fails because the server is busy.
pub async fn take(drive: &str) -> Place {
    places().take(drive, For::Unattended).await
}

/// A place for a request about `drive`, or a `429` when there is none soon.
pub async fn take_for_request(drive: &str) -> AtomicServerResult<Place> {
    places().take_within(drive, REQUEST_WAIT).await
}

/// The place for a run that has no host behind it: a manifest that is read, the
/// request an integration action prepares, an app that is checked. There is one
/// on top of the others. Such a run waits for nothing but itself, so a plugin
/// that holds a place and starts one always gets on. First come, first served.
pub(super) async fn take_without_host() -> AtomicServerResult<SemaphorePermit<'static>> {
    static ONE: Semaphore = Semaphore::const_new(1);
    match tokio::time::timeout(WITHOUT_HOST_WAIT, ONE.acquire()).await {
        Ok(permit) => permit.map_err(|e| e.to_string().into()),
        Err(_) => Err(busy()),
    }
}

fn busy() -> AtomicServerError {
    AtomicServerError {
        message: "This server is running as many plugins as it can. Try again in a moment.".into(),
        error_type: AppErrorType::TooManyRequests,
        error_resource: None,
    }
}

/// Holds all places `drive` may have, for tests of what waits for one.
#[cfg(test)]
pub(super) async fn take_all(drive: &str) -> Vec<Place> {
    let mut all = Vec::new();
    while all.len() < places().share {
        all.push(take(drive).await);
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHORT: Duration = Duration::from_millis(20);
    const LONG: Duration = Duration::from_secs(10);

    fn total(places: &Places) -> usize {
        let taken = places.taken.lock().unwrap();
        assert_eq!(taken.total, taken.by_drive.values().sum::<usize>());
        taken.total
    }

    #[tokio::test]
    async fn one_drive_leaves_a_place_for_another() {
        let places = Places::new(3);
        let first = places.take("did:ad:one", For::Unattended).await;
        // The same drive, named another way.
        let _second = places.take("did:ad:one?drive=x", For::Unattended).await;
        assert!(places.take_within("did:ad:one", SHORT).await.is_err());

        let other = places.take("did:ad:two", For::Unattended).await;
        let refused = places.take_within("did:ad:three", SHORT).await;
        assert!(refused.is_err(), "all places are taken");

        // The total has room again, the first drive still has its share.
        drop(other);
        assert!(places.take_within("did:ad:one", SHORT).await.is_err());
        drop(first);
        assert!(places.take_within("did:ad:one", SHORT).await.is_ok());
        assert_eq!(total(&places), 1);
    }

    /// Requests can wait and try again, so they leave one place for work that
    /// nobody watches, whatever drives they are about.
    #[tokio::test]
    async fn requests_leave_a_place_for_unattended_work() {
        let places = Places::new(3);
        let first = places.take_within("did:ad:one", SHORT).await.unwrap();
        let _second = places.take_within("did:ad:two", SHORT).await.unwrap();
        assert!(places.take_within("did:ad:three", SHORT).await.is_err());
        let worker = places.take("did:ad:three", For::Unattended);
        let _worker = tokio::time::timeout(LONG, worker).await.expect("free");
        drop(first);
        assert!(places.take_within("did:ad:three", SHORT).await.is_ok());
        assert_eq!(total(&places), 2);
    }

    #[tokio::test]
    async fn a_busy_server_says_so() {
        use actix_web::ResponseError;
        // At least one, and with one any drive can have it.
        let places = Places::new(0);
        let _only = places.take("did:ad:one", For::Unattended).await;
        let refused = places.take_within("did:ad:two", SHORT).await.err().unwrap();
        assert_eq!(
            refused.status_code(),
            actix_web::http::StatusCode::TOO_MANY_REQUESTS
        );
        assert!(refused.message.contains("as many plugins as it can"));
    }

    #[tokio::test]
    async fn who_waits_gets_the_place_that_is_given_back() {
        let places = Places::new(1);
        let held = places.take("did:ad:one", For::Unattended).await;

        // Someone who gives up while waiting leaves nothing behind.
        let mut gone = Box::pin(places.take("did:ad:one", For::Unattended));
        assert!(futures::poll!(&mut gone).is_pending());
        drop(gone);

        let mut waiting: Vec<_> = ["did:ad:one", "did:ad:two"]
            .map(|drive| Box::pin(places.take(drive, For::Unattended)))
            .into();
        for wait in &mut waiting {
            assert!(futures::poll!(wait).is_pending());
        }
        drop(held);
        for wait in waiting {
            drop(tokio::time::timeout(LONG, wait).await.expect("woken"));
        }
        assert_eq!(total(&places), 0);
    }

    /// Also when the server has one place and the plugin that holds it calls an
    /// integration, which prepares its request in JavaScript of its own.
    #[tokio::test]
    async fn a_plugin_that_starts_javascript_does_not_wait_for_itself() {
        use crate::plugins::js_runtime::{embedded_runtime, PluginHost};
        const INPUT: &str = r#"{"trigger":{"kind":"manual","at":0}}"#;
        struct RunsAnother;
        #[async_trait::async_trait]
        impl PluginHost for RunsAnother {
            async fn invoke_action(
                &mut self,
                _: String,
                _: &str,
                _: bool,
                _: Option<&str>,
            ) -> Result<String, String> {
                let runtime = embedded_runtime().map_err(|e| e.to_string())?;
                let source = "export function run() { return { inner: true }; }";
                runtime
                    .run_without_host(source, INPUT, LONG)
                    .await
                    .map_err(|e| e.to_string())?
            }
        }
        let places = Places::new(1);
        let runtime = embedded_runtime().unwrap();
        let source = "export function run(ctx) { return ctx.integration({}); }";
        let place = places.take_within("did:ad:one", SHORT).await.unwrap();
        let verdict = runtime.run(source, INPUT, RunsAnother).await.unwrap();
        assert!(verdict.unwrap().contains("inner"));
        drop(place);
        assert_eq!(total(&places), 0);
    }
}
