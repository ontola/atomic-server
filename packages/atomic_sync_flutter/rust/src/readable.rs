//! What the signed-in agent may see of the store. One store file holds the
//! data of every account that was used on this device, and the lists over all
//! drives (recents, search) do not look at rights: the node itself may read
//! everything. The lists of the bridge pass through here.

use atomic_lib::{
    agents::ForAgent,
    hierarchy::{check_rights_cached, Right, RightsCache},
    verbs::LocalStore,
    Db, Storelike, Subject,
};
use std::sync::Mutex;

/// Answers for one request: the verdicts are remembered, rights can change.
pub(crate) struct Readable<'a> {
    store: LocalStore<'a>,
    cache: Mutex<RightsCache>,
}

impl<'a> Readable<'a> {
    pub(crate) fn new(db: &'a Db) -> Self {
        let agent = match db.get_default_agent() {
            Ok(agent) => ForAgent::AgentSubject(agent.subject),
            Err(_) => ForAgent::Public,
        };
        Self {
            store: LocalStore(db, agent),
            cache: Mutex::default(),
        }
    }

    pub(crate) async fn has(&self, subject: &str) -> bool {
        let subject = Subject::from_raw(subject, self.store.get_base_domain().as_deref());
        let Ok(resource) = self.store.get_resource_shallow(&subject).await else {
            return false;
        };
        check_rights_cached(
            &self.store,
            &resource,
            &self.store.1,
            Right::Read,
            Some(&self.cache),
        )
        .await
        .is_ok()
    }

    /// Something that happened to `subject`: when it is deleted, whoever reads
    /// its drive may know.
    pub(crate) async fn has_event(&self, subject: &str, drive: &str) -> bool {
        self.has(subject).await
            || !self.store.0.has_resource_locally(subject) && self.has(drive).await
    }

    /// The answer of the embedded page's `search`: a list of subjects, or
    /// `{subjects, incomplete}`.
    pub(crate) async fn search_answer(&self, answer: String) -> Result<String, String> {
        let mut json: serde_json::Value =
            serde_json::from_str(&answer).map_err(|e| e.to_string())?;
        let hits = match json.get_mut("subjects") {
            Some(subjects) => subjects,
            None => &mut json,
        };
        if let Some(hits) = hits.as_array_mut() {
            for hit in std::mem::take(hits) {
                if self.has(hit.as_str().unwrap_or_default()).await {
                    hits.push(hit);
                }
            }
        }
        Ok(json.to_string())
    }
}
