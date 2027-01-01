//! Syncs the drives on this computer directly with web browsers and other apps
//! (`atomic_lib::sync::webrtc`). The data is in the embedded node, so the node
//! does it, also while the window is hidden.
//!
//! What to sync with is the page's to say: it knows the signalling service of
//! this build, the one the person chose, who is signed in, and which drives a
//! server has. So nothing starts before the page asks for it.

use crate::EmbeddedNode;
use atomic_lib::{
  identifiers::canonicalize_scheme,
  sync::webrtc::{DriveStatus, Options, PeerRoom, WebRtcSync},
  Db, Storelike,
};
use std::{
  collections::HashSet,
  sync::{Arc, RwLock},
  time::Duration,
};
use tokio::sync::Mutex;

/// Leaving the rooms takes a moment. The app does not wait longer to quit.
const QUIT_WITHIN: Duration = Duration::from_secs(2);

#[derive(serde::Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Plan {
  /// Who is signed in to the page.
  agent: String,
  /// Where devices find each other, for drives that name no service.
  signaling_url: Option<String>,
  /// Drives that everyone gets from a server.
  hosted: HashSet<String>,
  links: Vec<Link>,
}

/// A peer link or an accepted invite, as the page keeps them.
#[derive(serde::Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Link {
  drive: String,
  room: String,
  signaling_url: String,
  expected_peer: Option<String>,
  invitation: Option<String>,
  /// The person just opened the invite, of a drive that may be here already.
  #[serde(default)]
  asks_to_edit: bool,
}

struct Running {
  sync: WebRtcSync,
  plan: Plan,
  hosted: Arc<RwLock<HashSet<String>>>,
}

#[derive(Default)]
pub(crate) struct PeerSync(Mutex<Option<Running>>);

impl PeerSync {
  /// Makes the sync match `plan`, and tells how each drive is doing. Without a
  /// plan it stops.
  async fn follow(&self, store: &Db, plan: Option<Plan>) -> Vec<DriveStatus> {
    let mut running = self.0.lock().await;
    // Right after switching accounts the node can still be the previous one.
    let plan = plan.filter(|plan| acts_as(store, &plan.agent));
    let same_sync = |a: &Plan, b: &Plan| a.agent == b.agent && a.signaling_url == b.signaling_url;

    if let Some(old) = running.as_ref() {
      if !plan.as_ref().is_some_and(|plan| same_sync(plan, &old.plan)) {
        old.sync.stop().await;
        *running = None;
      }
    }

    let Some(plan) = plan else {
      return vec![];
    };
    let running = running.get_or_insert_with(|| Running::start(store, &plan));
    running.apply(plan);

    running.sync.statuses().into_values().collect()
  }

  /// The window came to the front, so the network may be back too.
  pub(crate) fn retry_now(&self) {
    if let Ok(running) = self.0.try_lock() {
      running.iter().for_each(|running| running.sync.rescan());
    }
  }

  /// Leaves the rooms, so that the other devices know at once.
  pub(crate) async fn quit(&self) {
    let leaving = async {
      if let Some(running) = self.0.lock().await.take() {
        running.sync.stop().await;
      }
    };
    let _ = tokio::time::timeout(QUIT_WITHIN, leaving).await;
  }
}

impl Running {
  fn start(store: &Db, plan: &Plan) -> Self {
    let hosted = Arc::new(RwLock::new(canonical(&plan.hosted)));
    let skip = hosted.clone();
    let sync = WebRtcSync::start(
      store.clone(),
      Options {
        signaling_url: plan.signaling_url.clone(),
        skip_drive: Some(Arc::new(move |drive| {
          skip.read().is_ok_and(|hosted| hosted.contains(drive))
        })),
        ..Default::default()
      },
    );

    Self {
      sync,
      plan: Plan {
        links: vec![],
        ..plan.clone()
      },
      hosted,
    }
  }

  fn apply(&mut self, plan: Plan) {
    if plan.hosted != self.plan.hosted {
      *self.hosted.write().unwrap_or_else(|e| e.into_inner()) = canonical(&plan.hosted);
      self.sync.rescan();
    }

    for link in &self.plan.links {
      if !plan.links.iter().any(|kept| kept.drive == link.drive) {
        self.sync.leave(&link.drive);
      }
    }

    for link in plan.links.iter().cloned() {
      if self.plan.links.contains(&link) {
        continue;
      }
      let joined = self.sync.join(PeerRoom {
        drive: link.drive,
        room: link.room,
        signaling_url: link.signaling_url,
        expected_peer: link.expected_peer,
        invitation: link.invitation,
        asks_to_edit: link.asks_to_edit,
      });
      if let Err(e) = joined {
        eprintln!("[peer sync] skipped a saved link: {e}");
      }
    }

    self.plan = plan;
  }
}

fn canonical(drives: &HashSet<String>) -> HashSet<String> {
  drives.iter().map(|d| canonicalize_scheme(d)).collect()
}

fn acts_as(store: &Db, agent: &str) -> bool {
  store
    .get_default_agent()
    .is_ok_and(|own| canonicalize_scheme(&own.subject.to_string()) == canonicalize_scheme(agent))
}

/// Sync with peers as `plan` says, and tell how it is going. The page repeats
/// this every few seconds. Between two calls, and while the page reloads, the
/// last plan stays in force.
///
/// A Tauri command and not an HTTP endpoint, for the reason `adopt_agent`
/// gives. Only for the main window: the launcher has no say in this.
#[tauri::command]
pub(crate) async fn peer_sync(
  window: tauri::WebviewWindow,
  plan: Option<Plan>,
  sync: tauri::State<'_, PeerSync>,
  node: tauri::State<'_, Arc<EmbeddedNode>>,
) -> Result<Vec<DriveStatus>, String> {
  if window.label() != "main" {
    return Err("Only the main window can sync with other devices.".into());
  }

  Ok(sync.follow(&node.require_store()?, plan).await)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn plan(agent: &str) -> Plan {
    Plan {
      agent: agent.into(),
      // Nothing listens there, so no room ever opens.
      signaling_url: Some("ws://127.0.0.1:1/webrtc-signal".into()),
      hosted: HashSet::new(),
      links: vec![],
    }
  }

  async fn settles(sync: &PeerSync, store: &Db, plan: &Plan, wanted: &[&str]) {
    let wanted: Vec<String> = wanted.iter().map(|d| canonicalize_scheme(d)).collect();
    let mut seen = vec![];
    for _ in 0..100 {
      let statuses = sync.follow(store, Some(plan.clone())).await;
      seen = statuses.into_iter().map(|status| status.drive).collect();
      if seen == wanted {
        return;
      }
      tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("expected {wanted:?}, got {seen:?}");
  }

  #[tokio::test(flavor = "multi_thread")]
  async fn follows_what_the_page_asks() {
    let store = Db::init_temp("desktop_peer_sync").await.unwrap();
    let (agent, drive) = store.setup("Alice").await.unwrap();
    let sync = PeerSync::default();
    let mut plan = plan(&agent.subject.to_string());

    // Someone else in the page than in the node: nothing starts.
    let other = Plan {
      agent: "atomic:agent:other".into(),
      ..plan.clone()
    };
    assert!(sync.follow(&store, Some(other)).await.is_empty());
    assert!(sync.0.lock().await.is_none());

    settles(&sync, &store, &plan, &[&drive]).await;

    // A server has it now. A link to it still counts.
    plan.hosted.insert(drive.clone());
    settles(&sync, &store, &plan, &[]).await;
    plan.links.push(Link {
      drive: drive.clone(),
      room: "ab".repeat(32),
      signaling_url: "ws://127.0.0.1:1/webrtc-signal".into(),
      expected_peer: None,
      invitation: None,
      asks_to_edit: false,
    });
    settles(&sync, &store, &plan, &[&drive]).await;
    plan.links.clear();
    settles(&sync, &store, &plan, &[]).await;

    // A build without a service contacts nobody.
    plan.hosted.clear();
    plan.signaling_url = None;
    settles(&sync, &store, &plan, &[]).await;
    assert!(sync.0.lock().await.is_some());

    // Signed out.
    assert!(sync.follow(&store, None).await.is_empty());
    assert!(sync.0.lock().await.is_none());
  }
}
