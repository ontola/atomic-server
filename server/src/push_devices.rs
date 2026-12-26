//! The phones to wake: which push endpoints belong to which agent.
//!
//! An app registers its endpoint here on every server it syncs with
//! (`/push-devices`). It is not a resource: the private drive, where a
//! `PushRegistration` lives, is on no server for most people. Stored as one
//! row per agent in [`Tree::PluginMeta`] and kept in memory, so a server
//! without any costs nothing. [`crate::wake`] sends to them.
//!
//! An endpoint is what it takes to send to a phone: it is never logged.

use std::collections::HashMap;
use std::sync::RwLock;

use actix_web::{web, HttpRequest, HttpResponse};
use atomic_lib::{
    agents::{agent_key, ForAgent},
    db::trees::{Method, Operation, Tree},
    errors::AtomicResult,
    Db,
};

use crate::{
    appstate::AppState,
    errors::{AppErrorType, AtomicServerError, AtomicServerResult},
    helpers,
};

const PREFIX: &str = "push-device/v1/";

/// Devices one agent may have. One more drops the one registered longest ago.
const MAX_PER_AGENT: usize = 10;

/// An FCM or UnifiedPush URL is a few hundred characters.
const MAX_ENDPOINT: usize = 2048;

/// The body of both methods is one endpoint.
pub const BODY_LIMIT: usize = 8 * 1024;

#[derive(Default)]
struct Devices {
    /// By [`agent_key`], the longest ago registered first.
    by_agent: HashMap<String, Vec<String>>,
    /// The agent an endpoint belongs to: a phone has one person at a time.
    owner: HashMap<String, String>,
}

pub struct PushDevices {
    store: Db,
    devices: RwLock<Devices>,
}

fn row(agent: &str, endpoints: &[String]) -> AtomicResult<Operation> {
    let val = match endpoints {
        [] => None,
        some => Some(serde_json::to_vec(some).map_err(|e| e.to_string())?),
    };
    Ok(Operation {
        tree: Tree::PluginMeta,
        method: match val {
            Some(_) => Method::Insert,
            None => Method::Delete,
        },
        key: format!("{PREFIX}{agent}").into_bytes(),
        val,
    })
}

impl PushDevices {
    pub fn open(store: Db) -> AtomicResult<Self> {
        let mut devices = Devices::default();
        for pair in store.kv.scan_prefix(Tree::PluginMeta, PREFIX.as_bytes()) {
            let (key, val) = pair?;
            let agent = String::from_utf8_lossy(&key[PREFIX.len()..]).into_owned();
            let Ok(endpoints) = serde_json::from_slice::<Vec<String>>(&val) else {
                tracing::warn!("push devices: skipped a row that cannot be read");
                continue;
            };
            for endpoint in &endpoints {
                devices.owner.insert(endpoint.clone(), agent.clone());
            }
            devices.by_agent.insert(agent, endpoints);
        }
        Ok(Self {
            store,
            devices: RwLock::new(devices),
        })
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, Devices> {
        self.devices.read().unwrap_or_else(|e| e.into_inner())
    }

    pub fn is_empty(&self) -> bool {
        self.read().by_agent.is_empty()
    }

    /// Whether the agent with this [`agent_key`] has a device.
    pub fn has(&self, agent: &str) -> bool {
        self.read().by_agent.contains_key(agent)
    }

    pub fn endpoints(&self, agent: &str) -> Vec<String> {
        self.read().by_agent.get(agent).cloned().unwrap_or_default()
    }

    /// Makes `endpoint` a device of `agent`, and of nobody else.
    pub fn register(&self, agent: &str, endpoint: &str) -> AtomicResult<()> {
        let mut devices = self.devices.write().unwrap_or_else(|e| e.into_inner());
        let mut mine = devices.by_agent.get(agent).cloned().unwrap_or_default();
        if mine.last().is_some_and(|last| last == endpoint) {
            return Ok(());
        }
        mine.retain(|e| e != endpoint);
        mine.push(endpoint.to_string());
        let dropped: Vec<String> = mine
            .drain(..mine.len().saturating_sub(MAX_PER_AGENT))
            .collect();

        let mut rows = vec![row(agent, &mine)?];
        let before = devices.owner.get(endpoint).filter(|o| *o != agent).cloned();
        let theirs = before.map(|other| {
            let mut left = devices.by_agent.get(&other).cloned().unwrap_or_default();
            left.retain(|e| e != endpoint);
            (other, left)
        });
        if let Some((other, left)) = &theirs {
            rows.push(row(other, left)?);
        }
        self.store.kv.apply_batch(&rows)?;

        for gone in dropped {
            devices.owner.remove(&gone);
        }
        devices.owner.insert(endpoint.into(), agent.into());
        devices.set(agent, mine);
        if let Some((other, left)) = theirs {
            devices.set(&other, left);
        }
        Ok(())
    }

    /// Forgets `endpoint` if it is a device of `agent`.
    pub fn unregister(&self, agent: &str, endpoint: &str) -> AtomicResult<()> {
        let mut devices = self.devices.write().unwrap_or_else(|e| e.into_inner());
        if devices.owner.get(endpoint).is_none_or(|o| o != agent) {
            return Ok(());
        }
        let mut mine = devices.by_agent.get(agent).cloned().unwrap_or_default();
        mine.retain(|e| e != endpoint);
        self.store.kv.apply_batch(&[row(agent, &mine)?])?;
        devices.owner.remove(endpoint);
        devices.set(agent, mine);
        Ok(())
    }
}

impl Devices {
    fn set(&mut self, agent: &str, endpoints: Vec<String>) {
        if endpoints.is_empty() {
            self.by_agent.remove(agent);
        } else {
            self.by_agent.insert(agent.into(), endpoints);
        }
    }
}

#[derive(serde::Deserialize)]
struct Body {
    endpoint: String,
}

/// The signed-in agent's key and the endpoint in the body.
async fn read_request(
    req: &HttpRequest,
    raw: &[u8],
    appstate: &AppState,
) -> AtomicServerResult<(String, String)> {
    let origin = crate::context::RequestContext::new(req, appstate).origin;
    let url = format!("{origin}{}", req.uri());
    let for_agent = helpers::get_client_agent_for_request(req, raw, appstate, &url).await?;
    helpers::enforce_write_rate_limit(appstate, req, &for_agent)?;
    let agent = match &for_agent {
        ForAgent::AgentSubject(subject) => agent_key(subject.as_str()),
        _ => None,
    };
    let agent = agent.ok_or_else(|| AtomicServerError {
        message: "Registering a device requires a signed-in agent".into(),
        error_type: AppErrorType::Unauthorized,
        error_resource: None,
    })?;
    let body: Body = helpers::parse_json(raw)?;
    Ok((agent, body.endpoint))
}

/// Whether this server may push to `endpoint`: https, or the origin the
/// operator configured, and what the notifier's guard allows.
fn check_endpoint(endpoint: &str, private_origin: Option<&url::Url>) -> AtomicServerResult<()> {
    let is_private = |url: &url::Url| private_origin.is_some_and(|o| o.origin() == url.origin());
    let allowed = endpoint.len() <= MAX_ENDPOINT
        && url::Url::parse(endpoint).is_ok_and(|url| url.scheme() == "https" || is_private(&url))
        && atomic_lib::client::helpers::notification_post(endpoint, private_origin).is_ok();
    if allowed {
        Ok(())
    } else {
        Err(AtomicServerError::bad_request(
            "This push endpoint is not allowed",
        ))
    }
}

/// `POST /push-devices` `{"endpoint": "<https url>"}`: wake this device when
/// something arrives for the agent that signed the request.
pub async fn register(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: HttpRequest,
) -> AtomicServerResult<HttpResponse> {
    let (agent, endpoint) = read_request(&req, &raw, &appstate).await?;
    let private_origin = appstate.config.opts.notify_private_push_origin.as_ref();
    check_endpoint(&endpoint, private_origin)?;
    appstate.wakes.devices.register(&agent, &endpoint)?;
    Ok(HttpResponse::NoContent().finish())
}

/// `DELETE /push-devices` with the same body: stop doing so. Also 204 for a
/// device that is not registered.
pub async fn unregister(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: HttpRequest,
) -> AtomicServerResult<HttpResponse> {
    let (agent, endpoint) = read_request(&req, &raw, &appstate).await?;
    appstate.wakes.devices.unregister(&agent, &endpoint)?;
    Ok(HttpResponse::NoContent().finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::{http::Method, test, App};
    use atomic_lib::agents::Agent;

    const PHONE: &str = "https://push.example/phone";

    #[tokio::test]
    async fn the_oldest_device_makes_room_and_all_of_it_is_stored() {
        let store = Db::init_redb(None).await.unwrap();
        let devices = PushDevices::open(store.clone()).unwrap();
        assert!(devices.is_empty());
        for i in 0..MAX_PER_AGENT {
            devices
                .register("a", &format!("https://p.example/{i}"))
                .unwrap();
        }
        // Again: now the newest, so 1 is the oldest.
        devices.register("a", "https://p.example/0").unwrap();
        devices.register("a", "https://p.example/new").unwrap();
        let mine = devices.endpoints("a");
        assert_eq!(mine.len(), MAX_PER_AGENT);
        assert!(!mine.contains(&"https://p.example/1".to_string()));
        assert!(mine.contains(&"https://p.example/0".to_string()));

        let reopened = PushDevices::open(store).unwrap();
        assert_eq!(reopened.endpoints("a"), mine);
    }

    #[tokio::test]
    async fn a_phone_belongs_to_the_last_account_on_it() {
        let store = Db::init_redb(None).await.unwrap();
        let devices = PushDevices::open(store.clone()).unwrap();
        devices.register("a", PHONE).unwrap();
        devices.register("b", PHONE).unwrap();
        assert!(!devices.has("a"));
        assert_eq!(devices.endpoints("b"), [PHONE]);

        // Not theirs any more, so not theirs to remove.
        devices.unregister("a", PHONE).unwrap();
        assert!(devices.has("b"));
        assert!(!PushDevices::open(store.clone()).unwrap().has("a"));
        devices.unregister("b", PHONE).unwrap();
        devices.unregister("b", PHONE).unwrap();
        assert!(PushDevices::open(store).unwrap().is_empty());
    }

    fn signed(appstate: &AppState, agent: &Agent, method: Method, body: &str) -> test::TestRequest {
        let origin = appstate.config.get_origin();
        let headers = atomic_lib::client::get_authentication_headers_v2(
            method.as_str(),
            &format!("{origin}/push-devices"),
            body.as_bytes(),
            agent,
        )
        .unwrap();
        let mut request = unsigned(&origin, method, body);
        for header in headers {
            request = request.insert_header(header);
        }
        request
    }

    fn unsigned(origin: &str, method: Method, body: &str) -> test::TestRequest {
        let authority = origin.split("://").nth(1).unwrap().to_string();
        test::TestRequest::with_uri("/push-devices")
            .method(method)
            .insert_header(("Host", authority))
            .set_payload(body.to_string())
    }

    #[actix_rt::test]
    async fn only_a_signed_in_agent_registers_an_allowed_endpoint() {
        let appstate = crate::tests::init_test_appstate(&["--write-rate-limit", "6"]).await;
        let app = test::init_service(
            App::new()
                .app_data(web::Data::new(appstate.clone()))
                .configure(crate::routes::config_routes),
        )
        .await;
        let anna = Agent::new(Some("Anna")).unwrap();
        let key = agent_key(anna.subject.as_str()).unwrap();
        let body = |endpoint: &str| serde_json::json!({ "endpoint": endpoint }).to_string();
        let phone = body(PHONE);
        let origin = appstate.config.get_origin();

        let request = unsigned(&origin, Method::POST, &phone).to_request();
        assert_eq!(test::call_service(&app, request).await.status(), 401);
        assert!(appstate.wakes.devices.is_empty());

        for (method, body, status) in [
            (Method::POST, phone.clone(), 204),
            (Method::POST, phone.clone(), 204),
            (Method::POST, body("https://127.0.0.1/x"), 400),
            (Method::POST, body("http://push.example/x"), 400),
            (Method::DELETE, body("https://push.example/other"), 204),
        ] {
            let request = signed(&appstate, &anna, method, &body).to_request();
            assert_eq!(test::call_service(&app, request).await.status(), status);
            assert_eq!(appstate.wakes.devices.endpoints(&key), [PHONE]);
        }
        let mut statuses = Vec::new();
        for _ in 0..2 {
            let request = signed(&appstate, &anna, Method::DELETE, &phone).to_request();
            statuses.push(test::call_service(&app, request).await.status().as_u16());
        }
        assert_eq!(statuses, [204, 429]);
        assert!(!appstate.wakes.devices.has(&key));
    }
}
