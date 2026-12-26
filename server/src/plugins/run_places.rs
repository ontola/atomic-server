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
/// How long [`WithoutHost::Check`] waits. Each run there takes seconds at most,
/// so this is for a server on which many come at once.
const CHECK_WAIT: Duration = Duration::from_secs(60);

/// Who asks for a place.
#[derive(Clone, Copy, PartialEq)]
enum For {
    /// Someone waits for the answer, and can try again.
    Request,
    /// Nobody does: a schedule, trigger, sync or background run.
    Unattended,
}

/// Why there is no place now.
enum Full {
    /// The drive has its share; others may still get one.
    Drive,
    Server,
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

    fn try_take(self: &Arc<Self>, drive: &str, who: For) -> Result<Place, Full> {
        let mut taken = self.taken.lock().unwrap_or_else(|e| e.into_inner());
        let of_drive = taken.by_drive.get(drive).copied().unwrap_or(0);
        let request = usize::from(who == For::Request);
        if of_drive >= self.share {
            return Err(Full::Drive);
        }
        if taken.total >= self.most || (who == For::Request && taken.requests >= self.share) {
            return Err(Full::Server);
        }
        taken.total += 1;
        taken.requests += request;
        taken.by_drive.insert(drive.to_string(), of_drive + 1);
        Ok(Place {
            places: self.clone(),
            drive: drive.to_string(),
            who,
        })
    }

    /// Waits for a place. Unattended work of a drive that has its share does
    /// not: the worker that asks also serves other drives.
    async fn take(self: &Arc<Self>, drive: &str, who: For) -> Option<Place> {
        let drive = atomic_lib::db::drive_events::pure(drive);
        loop {
            // Made before looking: it hears of every place that is given back
            // from here on, also before it is first polled.
            let freed = self.freed.notified();
            match self.try_take(&drive, who) {
                Ok(place) => return Some(place),
                Err(Full::Drive) if who == For::Unattended => return None,
                Err(_) => freed.await,
            }
        }
    }

    async fn take_within(
        self: &Arc<Self>,
        drive: &str,
        wait: Duration,
    ) -> AtomicServerResult<Place> {
        tokio::time::timeout(wait, self.take(drive, For::Request))
            .await
            .ok()
            .flatten()
            .ok_or_else(busy)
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

/// A place for work of `drive` nobody waits for. Waits as long as it takes when
/// the server is full: such work never fails because the server is busy. `None`
/// when only the drive itself has its share: leave the work due, so that it is
/// tried again later and the work of other drives goes on.
pub async fn take(drive: &str) -> Option<Place> {
    places().take(drive, For::Unattended).await
}

/// A place for a request about `drive`, or a `429` when there is none soon.
pub async fn take_for_request(drive: &str) -> AtomicServerResult<Place> {
    places().take_within(drive, REQUEST_WAIT).await
}

/// Where a run works that has no host behind it, and so waits for nothing.
pub enum WithoutHost<'a> {
    /// In the place its caller has, before or after the run that is for.
    In(&'a Place),
    /// In the extra place for the request an integration action prepares while
    /// the plugin that asked for it waits.
    Action,
    /// In the extra place for what a person asks for: a manifest to publish or
    /// approve, an app to check. There may be many of those, so they never
    /// share a place with what a running plugin needs.
    Check,
    /// There too, for an app that is used: that stops itself in time.
    Try,
}

impl WithoutHost<'_> {
    pub(super) async fn enter(self) -> AtomicServerResult<Option<SemaphorePermit<'static>>> {
        static ACTION: Semaphore = Semaphore::const_new(1);
        static CHECK: Semaphore = Semaphore::const_new(1);
        let entered = match self {
            Self::In(_) => return Ok(None),
            // As long as it takes: few can wait here, each for a short run.
            Self::Action => ACTION.acquire().await,
            Self::Check | Self::Try => tokio::time::timeout(CHECK_WAIT, CHECK.acquire())
                .await
                .map_err(|_| busy())?,
        };
        entered.map(Some).map_err(|e| e.to_string().into())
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
    while let Some(place) = take(drive).await {
        all.push(place);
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
        let first = places.take("did:ad:one", For::Unattended).await.unwrap();
        // The same drive, named another way.
        let _second = places
            .take("did:ad:one?drive=x", For::Unattended)
            .await
            .unwrap();
        assert!(places.take_within("did:ad:one", SHORT).await.is_err());
        // Its unattended work does not wait: the others' would wait behind it.
        let skipped = places.take("did:ad:one", For::Unattended);
        assert!(tokio::time::timeout(LONG, skipped).await.unwrap().is_none());

        let other = places.take("did:ad:two", For::Unattended).await.unwrap();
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
        let _worker = tokio::time::timeout(LONG, worker).await.unwrap().unwrap();
        drop(first);
        assert!(places.take_within("did:ad:three", SHORT).await.is_ok());
        assert_eq!(total(&places), 2);
    }

    #[tokio::test]
    async fn a_busy_server_says_so() {
        use actix_web::ResponseError;
        // At least one, and with one any drive can have it.
        let places = Places::new(0);
        let _only = places.take("did:ad:one", For::Unattended).await.unwrap();
        let refused = places.take_within("did:ad:two", SHORT).await.err().unwrap();
        assert_eq!(
            refused.status_code(),
            actix_web::http::StatusCode::TOO_MANY_REQUESTS
        );
        assert!(refused.message.contains("as many plugins as it can"));
    }

    #[tokio::test]
    async fn who_waits_gets_the_place_that_is_given_back() {
        let places = Places::new(2);
        let _other = places.take("did:ad:zero", For::Unattended).await.unwrap();
        let held = places.take("did:ad:one", For::Unattended).await.unwrap();

        // Someone who gives up while waiting leaves nothing behind.
        let mut gone = Box::pin(places.take("did:ad:two", For::Unattended));
        assert!(futures::poll!(&mut gone).is_pending());
        drop(gone);

        let mut waiting: Vec<_> = ["did:ad:two", "did:ad:three"]
            .map(|drive| Box::pin(places.take(drive, For::Unattended)))
            .into();
        for wait in &mut waiting {
            assert!(futures::poll!(wait).is_pending());
        }
        drop(held);
        for wait in waiting {
            drop(
                tokio::time::timeout(LONG, wait)
                    .await
                    .expect("woken")
                    .unwrap(),
            );
        }
        assert_eq!(total(&places), 1);
    }

    /// Also when the server has one place and the plugin that holds it calls an
    /// integration, which prepares its request in JavaScript of its own.
    #[tokio::test]
    async fn a_plugin_that_starts_javascript_does_not_wait_for_itself() {
        use crate::plugins::js_runtime::{embedded_runtime, PluginHost, WITHOUT_HOST_DEADLINE};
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
                    .run_without_host(WithoutHost::Action, source, INPUT, WITHOUT_HOST_DEADLINE)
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
