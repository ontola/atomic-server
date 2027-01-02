//! A push gateway from plain HTTP to Firebase Cloud Messaging.
//!
//! The notifier ([`crate::notifier`]) POSTs each notification to whatever push
//! endpoint a device registered: a URL, as UnifiedPush expects. An app that
//! receives pushes through FCM (Android without a distributor app, iOS through
//! FCM's APNs bridge) registers `https://<this server>/push/fcm/<token>`
//! instead, and this route hands the message to FCM.
//!
//! Only the app's publisher holds the Firebase service account, so this runs
//! on one server they operate (`--push-fcm-credentials`). Every other server,
//! self-hosted ones too, just POSTs to that URL and needs no keys.
//!
//! Whatever the body says, the phone gets only `{"wake":"sync"}`: the app
//! syncs and decides itself what to show. The route takes no credentials, so
//! what a sender writes never reaches a screen.

use std::sync::OnceLock;

use actix_web::{web, HttpResponse};
use base64::Engine;
use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
use serde::Deserialize;
use tokio::sync::Mutex;

const SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";
/// FCM allows 4 KB of data.
const MAX_BODY: usize = 4096;

/// The fields of a Firebase service account JSON that matter here.
#[derive(Deserialize)]
struct ServiceAccount {
    project_id: String,
    client_email: String,
    private_key: String,
    #[serde(default = "default_token_uri")]
    token_uri: String,
}

fn default_token_uri() -> String {
    "https://oauth2.googleapis.com/token".into()
}

pub struct FcmGateway {
    account: ServiceAccount,
    key: RsaKeyPair,
    client: reqwest::Client,
    /// The access token and when it expires (unix seconds).
    token: Mutex<Option<(String, u64)>>,
}

static GATEWAY: OnceLock<FcmGateway> = OnceLock::new();

/// Messages one address may send per minute. The route takes no credentials
/// (a sender is any server whose users registered a token here), so the
/// address is what bounds how much of the FCM quota one sender can use.
/// Generous: a sender is a whole server, not a person.
const PER_SENDER_PER_MINUTE: u32 = 3000;

/// The server's write limiter, with a budget of its own for this route. Keyed
/// by peer address like every unsigned request (see `helpers::peer_ip`).
static SENDERS: std::sync::LazyLock<crate::rate_limit::WriteRateLimiter> =
    std::sync::LazyLock::new(|| crate::rate_limit::WriteRateLimiter::new(0, PER_SENDER_PER_MINUTE));

/// Reads the service account. Called once at start when
/// `--push-fcm-credentials` is set; the route answers 404 without it.
pub fn init(path: &std::path::Path) -> Result<(), String> {
    let json =
        std::fs::read_to_string(path).map_err(|e| format!("reading {}: {e}", path.display()))?;
    let gateway = FcmGateway::new(&json)?;
    tracing::info!(
        "push gateway: FCM for project {} on /push/fcm/{{token}}",
        gateway.account.project_id
    );
    let _ = GATEWAY.set(gateway);
    Ok(())
}

fn pem_to_der(pem: &str) -> Result<Vec<u8>, String> {
    let b64: String = pem
        .lines()
        .filter(|l| !l.starts_with("-----"))
        .collect::<Vec<_>>()
        .concat();
    base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("private_key: {e}"))
}

fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// The FCM message that wakes the app with this token.
fn fcm_message(token: &str) -> serde_json::Value {
    serde_json::json!({ "message": {
        "token": token,
        "data": { "wake": "sync" },
        // Of the wake-ups a phone that is off missed, one is enough.
        "android": { "priority": "high", "collapse_key": "wake" },
        // Wakes the iOS app in the background to show its own text.
        "apns": {
            "headers": { "apns-priority": "5", "apns-push-type": "background" },
            "payload": { "aps": { "content-available": 1 } },
        },
    }})
}

impl FcmGateway {
    fn new(json: &str) -> Result<Self, String> {
        let account: ServiceAccount =
            serde_json::from_str(json).map_err(|e| format!("service account: {e}"))?;
        let key = RsaKeyPair::from_pkcs8(&pem_to_der(&account.private_key)?)
            .map_err(|e| format!("private_key: {e}"))?;
        atomic_lib::client::install_default_crypto_provider();
        #[allow(clippy::disallowed_methods)] // fixed Google OAuth/FCM endpoints
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            account,
            key,
            client,
            token: Mutex::new(None),
        })
    }

    /// A signed JWT that Google trades for an access token.
    fn assertion(&self, now: u64) -> Result<String, String> {
        let header = b64url(br#"{"alg":"RS256","typ":"JWT"}"#);
        let claims = b64url(
            serde_json::json!({
                "iss": self.account.client_email,
                "scope": SCOPE,
                "aud": self.account.token_uri,
                "iat": now,
                "exp": now + 3600,
            })
            .to_string()
            .as_bytes(),
        );
        let input = format!("{header}.{claims}");
        let mut sig = vec![0; self.key.public().modulus_len()];
        self.key
            .sign(
                &RSA_PKCS1_SHA256,
                &ring::rand::SystemRandom::new(),
                input.as_bytes(),
                &mut sig,
            )
            .map_err(|e| format!("signing: {e}"))?;
        Ok(format!("{input}.{}", b64url(&sig)))
    }

    async fn access_token(&self) -> Result<String, String> {
        let mut cached = self.token.lock().await;
        let now = now_secs();
        if let Some((token, until)) = cached.as_ref() {
            if *until > now + 60 {
                return Ok(token.clone());
            }
        }
        let form = format!(
            "grant_type={}&assertion={}",
            urlencoding::encode("urn:ietf:params:oauth:grant-type:jwt-bearer"),
            self.assertion(now)?
        );
        let res: serde_json::Value = self
            .client
            .post(&self.account.token_uri)
            .header("content-type", "application/x-www-form-urlencoded")
            .body(form)
            .send()
            .await
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        let token = res["access_token"]
            .as_str()
            .ok_or_else(|| format!("no access token: {res}"))?
            .to_string();
        let ttl = res["expires_in"].as_u64().unwrap_or(3600);
        *cached = Some((token.clone(), now + ttl));
        Ok(token)
    }

    async fn send(&self, token: &str) -> Result<u16, String> {
        let access = self.access_token().await?;
        let url = format!(
            "https://fcm.googleapis.com/v1/projects/{}/messages:send",
            self.account.project_id
        );
        let res = self
            .client
            .post(url)
            .bearer_auth(access)
            .json(&fcm_message(token))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = res.status().as_u16();
        if status < 400 {
            return Ok(status);
        }
        let answer = res.text().await.unwrap_or_default();
        if is_unregistered(status, &answer) {
            return Ok(UNREGISTERED);
        }
        tracing::warn!("push gateway: FCM answered {status}: {answer}");
        Ok(status)
    }
}

/// What [`FcmGateway::send`] answers for a token FCM no longer knows.
const UNREGISTERED: u16 = 410;

/// Whether FCM says that this token is gone. A 404 can also mean that the
/// project was not found, which is no reason to drop a token.
fn is_unregistered(status: u16, answer: &str) -> bool {
    let json: serde_json::Value = serde_json::from_str(answer).unwrap_or_default();
    let details = json["error"]["details"].as_array();
    status == 404 && details.is_some_and(|all| all.iter().any(|d| d["errorCode"] == "UNREGISTERED"))
}

/// `POST /push/fcm/{token}`: wakes the app with that FCM token. Answers
/// 410 when FCM no longer knows the token, so a sender can drop it. A gateway
/// whose credentials do not load answers 503, not the 404 of a server that is
/// none: a sender drops a token for that too.
pub async fn handle(
    appstate: web::Data<crate::appstate::AppState>,
    req: actix_web::HttpRequest,
    token: web::Path<String>,
    body: web::Bytes,
) -> HttpResponse {
    let Some(gateway) = GATEWAY.get() else {
        if appstate.config.opts.push_fcm_credentials.is_some() {
            return HttpResponse::ServiceUnavailable().finish();
        }
        return HttpResponse::NotFound().finish();
    };
    if let Err(limited) = SENDERS.check(&crate::helpers::peer_ip(&req), true) {
        return HttpResponse::TooManyRequests()
            .insert_header(("Retry-After", limited.retry_after_secs.to_string()))
            .finish();
    }
    if body.len() > MAX_BODY {
        return HttpResponse::PayloadTooLarge().finish();
    }
    match gateway.send(&token).await {
        Ok(s) if s < 300 => HttpResponse::Created().finish(),
        Ok(UNREGISTERED) => HttpResponse::Gone().finish(),
        Ok(400) => HttpResponse::BadRequest().body("FCM rejected the message"),
        Ok(_) | Err(_) => HttpResponse::BadGateway().finish(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sender_has_a_budget_of_its_own() {
        for _ in 0..PER_SENDER_PER_MINUTE {
            assert!(SENDERS.check("192.0.2.1", true).is_ok());
        }
        let limited = SENDERS.check("192.0.2.1", true).unwrap_err();
        assert!(limited.retry_after_secs >= 1);
        assert!(SENDERS.check("192.0.2.2", true).is_ok());
    }

    #[test]
    fn only_an_unregistered_token_is_gone() {
        let answer = |code: &str| {
            serde_json::json!({ "error": { "code": 404, "status": "NOT_FOUND", "details": [
                { "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", "errorCode": code }
            ]}})
            .to_string()
        };
        assert!(is_unregistered(404, &answer("UNREGISTERED")));
        assert!(!is_unregistered(404, &answer("OTHER")));
        assert!(!is_unregistered(404, "Not found"));
        assert!(!is_unregistered(500, &answer("UNREGISTERED")));
    }

    #[test]
    fn the_message_only_wakes() {
        let m = &fcm_message("t")["message"];
        assert_eq!(m["token"], "t");
        assert_eq!(m["data"], serde_json::json!({ "wake": "sync" }));
        assert_eq!(m["android"]["priority"], "high");
        assert_eq!(m["apns"]["payload"]["aps"]["content-available"], 1);
        assert!(m.get("notification").is_none());
    }
}
