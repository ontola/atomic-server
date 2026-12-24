use super::*;
use crate::agents::Agent;
use crate::host::log::{append_log_entry, recent_log_entries};
use crate::host::NoPush;
use crate::invite_token::grant_rights;
use crate::runtime::AtomicNode;
use crate::vault::sync::parse_segment_key;
use std::sync::{Arc, Mutex};

const VAULT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// The parts of the account service a vault uses, in memory.
#[derive(Default)]
struct Service {
    epoch: u32,
    envelope: String,
    objects: BTreeMap<String, Stored>,
    checkpoints: Vec<u64>,
    requests: Vec<String>,
    /// Refuse the next request whose path ends with this.
    fail: Option<&'static str>,
    /// Do the next request whose path ends with this, but lose the answer.
    lose: Option<&'static str>,
}

struct Stored {
    epoch: u32,
    body: Vec<u8>,
    confirmed: bool,
}

#[derive(Clone)]
pub(crate) struct Account {
    service: Arc<Mutex<Service>>,
    writer_id: String,
}

fn service() -> Arc<Mutex<Service>> {
    Arc::new(Mutex::new(Service {
        epoch: 1,
        ..Default::default()
    }))
}

impl Account {
    fn new(service: &Arc<Mutex<Service>>, id: &str) -> Self {
        Self {
            service: service.clone(),
            writer_id: id.repeat(64),
        }
    }
    fn requests(&self) -> Vec<String> {
        std::mem::take(&mut self.service.lock().unwrap().requests)
    }
}

impl Service {
    fn answer(&mut self, writer_id: &str, path: &str, body: &Json) -> AtomicResult<Json> {
        let state = json!({"drive_pseudonym": VAULT, "key_epoch": self.epoch});
        let what = path.rsplit('/').next().unwrap();
        Ok(match what {
            "enroll" => json!({ "enrollment": state }),
            "writer-id" => json!({ "writer_id": writer_id }),
            "state" => {
                let mut lanes = BTreeMap::<String, u32>::new();
                for (key, _) in self.objects.iter().filter(|(_, o)| o.confirmed) {
                    if let Some((lane, n)) = parse_segment_key(key) {
                        let head = lanes.entry(lane).or_default();
                        *head = (*head).max(n);
                    }
                }
                let checkpoints: Vec<_> = self
                    .checkpoints
                    .iter()
                    .map(|n| json!({ "checkpoint_n": n }))
                    .collect();
                json!({"enrollment": state, "lanes": lanes, "checkpoints": checkpoints})
            }
            "rekey" => {
                if body["previous_epoch"] != json!(self.epoch) {
                    return Err("key epoch mismatch".into());
                }
                self.epoch += 1;
                self.envelope = body["envelope"].as_str().unwrap().into();
                json!({"key_epoch": self.epoch})
            }
            "key" => {
                json!({"drive_pseudonym": VAULT, "key_epoch": self.epoch, "envelope": self.envelope})
            }
            "objects" => self
                .objects
                .iter()
                .filter(|(_, o)| o.confirmed)
                .map(|(key, o)| json!({"object_id": key, "object_key": key, "key_epoch": o.epoch}))
                .collect(),
            "download-urls" => {
                let ids = body["object_ids"].as_array().unwrap();
                assert!(ids.len() <= 64);
                let links: Vec<_> = ids
                    .iter()
                    .map(|id| json!({"object_id": id, "object_key": id, "url": id}))
                    .collect();
                json!({ "downloads": links })
            }
            "upload-urls" => {
                assert_eq!(body["shared"], json!(true));
                let object = &body["objects"][0];
                assert_eq!(object["key_epoch"], json!(self.epoch));
                let key = if object["kind"] == json!("checkpoint") {
                    crate::vault::sync::checkpoint_key(
                        VAULT,
                        object["checkpoint_n"].as_u64().unwrap(),
                    )
                } else {
                    crate::vault::sync::segment_key(
                        VAULT,
                        object["lane_device_pubkey"].as_str().unwrap(),
                        object["segment"].as_u64().unwrap() as u32,
                    )
                };
                json!({"uploads": [{"object_id": key, "object_key": key, "url": key}]})
            }
            "confirm-upload" => {
                let entry = &body["confirmations"][0];
                let object = self
                    .objects
                    .get_mut(entry["object_id"].as_str().unwrap())
                    .ok_or("object not found")?;
                assert_eq!(entry["size_bytes"], json!(object.body.len()));
                object.confirmed = true;
                json!({"confirmed": 1})
            }
            "checkpoint" => {
                self.checkpoints
                    .push(body["checkpoint_n"].as_u64().unwrap());
                json!({})
            }
            other => return Err(format!("unknown request {other}").into()),
        })
    }
}

#[async_trait]
impl Transport for Account {
    async fn api(&self, method: &str, path: &str, body: Option<Json>) -> AtomicResult<Json> {
        let mut service = self.service.lock().unwrap();
        let what = path.rsplit('/').next().unwrap();
        service.requests.push(format!("{method} {what}"));
        if service.fail.take_if(|f| *f == what).is_some() {
            return Err("offline".into());
        }
        let answer = service.answer(&self.writer_id, path, &body.unwrap_or_default())?;
        if service.lose.take_if(|f| *f == what).is_some() {
            return Err("connection lost".into());
        }
        Ok(answer)
    }
    async fn put(
        &self,
        url: &str,
        _headers: &[(String, String)],
        body: Vec<u8>,
    ) -> AtomicResult<()> {
        let mut service = self.service.lock().unwrap();
        service.requests.push("PUT".into());
        let epoch = service.epoch;
        service.objects.insert(
            url.into(),
            Stored {
                epoch,
                body,
                confirmed: false,
            },
        );
        Ok(())
    }
    async fn get(&self, url: &str, _headers: &[(String, String)]) -> AtomicResult<Vec<u8>> {
        let mut service = self.service.lock().unwrap();
        service.requests.push("GET object".into());
        Ok(service.objects[url].body.clone())
    }
}

pub(crate) struct Family {
    service: Arc<Mutex<Service>>,
    pub a: Db,
    pub b: Db,
    pub bob: Agent,
    pub drive: Subject,
    pub phone_a: Account,
    pub phone_b: Account,
}

pub(crate) async fn family(name: &str) -> AtomicResult<Family> {
    let a = Db::init_temp(&format!("{name}_a")).await?;
    let b = Db::init_temp(&format!("{name}_b")).await?;
    a.setup("Alice").await?;
    let (bob, _) = b.setup("Bob").await?;
    let drive = Subject::from_raw(&a.create_drive("Family").await?, None);
    grant_rights(bob.subject.as_str(), drive.as_str(), true, &a).await?;
    // The invite brought the drive to the other phone before.
    let root = a.get_resource(&drive).await?;
    b.add_resource_opts(&root, false, true, true).await?;
    let service = service();
    Ok(Family {
        phone_a: Account::new(&service, "c"),
        phone_b: Account::new(&service, "d"),
        service,
        a,
        b,
        bob,
        drive,
    })
}

impl Family {
    /// The messages of a pairing, as they travel between two phones.
    pub async fn pair(&self) -> AtomicResult<()> {
        let invitation = Invitation::open(&self.a, &self.phone_a, &self.drive).await?;
        let hello: Hello = wire(&invitation.hello(&self.a)?)?;
        let request: Enrollment = wire(&enroll(&self.b, &hello).await?)?;
        assert_eq!(request.writer(), self.bob.subject.as_str());
        let offer = invitation.offer(&self.a, &[request]).await?;
        let received: Pairing = wire(offer.pairing())?;
        let reply: Acceptance = wire(&accept(&self.b, &self.phone_b, &hello, &received).await?)?;
        offer.finish(&self.a, &self.phone_a, vec![reply]).await
    }
    pub async fn sync_a(&self, changed: bool) -> AtomicResult<SyncReport> {
        sync(&self.a, &self.phone_a, &self.drive, changed).await
    }
    pub async fn sync_b(&self, changed: bool) -> AtomicResult<SyncReport> {
        sync(&self.b, &self.phone_b, &self.drive, changed).await
    }
    pub async fn log(&self, db: &Db, text: &str) -> AtomicResult<()> {
        append_log_entry(
            &AtomicNode::from_db(db.clone()),
            &NoPush,
            self.drive.as_str(),
            &json!({ "t": text }),
            Some("2026-12-24"),
            None,
        )
        .await?;
        Ok(())
    }
    pub async fn entries(&self, db: &Db) -> AtomicResult<Vec<String>> {
        let mut texts: Vec<_> = recent_log_entries(db, self.drive.as_str(), 100)
            .await?
            .iter()
            .map(|e| e["t"].as_str().unwrap().to_string())
            .collect();
        texts.sort();
        Ok(texts)
    }
}

fn wire<T: Serialize, R: serde::de::DeserializeOwned>(value: &T) -> AtomicResult<R> {
    Ok(serde_json::from_slice(&serde_json::to_vec(value)?)?)
}

#[tokio::test]
async fn two_phones_that_are_never_online_together_share_the_log() -> AtomicResult<()> {
    let f = family("vault_client_share").await?;
    f.pair().await?;
    f.log(&f.a, "feeding").await?;
    let first = f.sync_a(true).await?;
    assert!(first.uploaded);
    assert_eq!(f.sync_b(false).await?.downloaded, 1);
    assert_eq!(f.entries(&f.b).await?, ["feeding"]);

    f.log(&f.b, "sleep").await?;
    f.log(&f.a, "diaper").await?;
    let sent = f.sync_b(true).await?;
    assert!(sent.uploaded && sent.bytes < 4_000, "{sent:?}");
    f.sync_a(true).await?;
    f.sync_b(false).await?;
    for db in [&f.a, &f.b] {
        assert_eq!(f.entries(db).await?, ["diaper", "feeding", "sleep"]);
    }
    Ok(())
}

#[tokio::test]
async fn a_pass_without_news_is_one_request() -> AtomicResult<()> {
    let f = family("vault_client_idle").await?;
    f.pair().await?;
    f.log(&f.a, "feeding").await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    f.sync_a(false).await?;
    f.phone_a.requests();
    for _ in 0..3 {
        assert_eq!(f.sync_a(false).await?, SyncReport::default());
        assert_eq!(f.sync_b(false).await?, SyncReport::default());
    }
    assert_eq!(f.phone_a.requests(), vec!["GET state"; 6]);
    Ok(())
}

#[tokio::test]
async fn an_interrupted_upload_is_sent_again() -> AtomicResult<()> {
    let f = family("vault_client_retry").await?;
    f.pair().await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    for step in ["upload-urls", "confirm-upload"] {
        f.log(&f.b, step).await?;
        f.service.lock().unwrap().fail = Some(step);
        assert!(f.sync_b(true).await.is_err());
        assert!(f.sync_b(true).await?.uploaded);
    }
    // Confirmed at the service, but this phone never heard.
    f.log(&f.b, "lost answer").await?;
    f.service.lock().unwrap().lose = Some("confirm-upload");
    assert!(f.sync_b(true).await.is_err());
    f.sync_b(true).await?;
    f.sync_a(false).await?;
    assert_eq!(
        f.entries(&f.a).await?,
        ["confirm-upload", "lost answer", "upload-urls"]
    );
    Ok(())
}

#[tokio::test]
async fn a_rotation_whose_answer_was_lost_still_works() -> AtomicResult<()> {
    let f = family("vault_client_rekey").await?;
    f.service.lock().unwrap().lose = Some("rekey");
    assert!(f.pair().await.is_err());
    f.log(&f.a, "feeding").await?;
    f.sync_a(true).await?;
    f.sync_b(false).await?;
    assert_eq!(f.entries(&f.b).await?, ["feeding"]);

    // One that never happened leaves the working key in place.
    f.service.lock().unwrap().fail = Some("rekey");
    assert!(f.pair().await.is_err());
    f.log(&f.b, "sleep").await?;
    f.sync_b(true).await?;
    f.sync_a(false).await?;
    assert_eq!(f.entries(&f.a).await?, ["feeding", "sleep"]);
    Ok(())
}

#[tokio::test]
async fn a_key_this_phone_did_not_agree_to_is_refused() -> AtomicResult<()> {
    let f = family("vault_client_pin").await?;
    f.pair().await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    // The owner starts over without the other phone.
    let alone = Invitation::open(&f.a, &f.phone_a, &f.drive).await?;
    alone
        .offer(&f.a, &[])
        .await?
        .finish(&f.a, &f.phone_a, vec![])
        .await?;
    f.sync_a(true).await?;
    let err = f.sync_b(true).await.unwrap_err();
    assert!(err.to_string().contains("Pair this device again"), "{err}");
    f.pair().await?;
    f.log(&f.a, "again").await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    assert_eq!(f.entries(&f.b).await?, ["again"]);
    Ok(())
}

#[tokio::test]
async fn only_the_creator_of_the_drive_can_invite() -> AtomicResult<()> {
    let f = family("vault_client_creator").await?;
    let hello = Hello {
        drive: f.drive.to_string(),
        owner: f.bob.subject.to_string(),
        pseudonym: VAULT.into(),
        epoch: 2,
    };
    assert!(enroll(&f.a, &hello).await.is_err());
    unlink(&f.a, &f.drive)?;
    assert!(f.sync_a(true).await.is_err());
    Ok(())
}

#[test]
fn sessions_only_go_over_https() {
    let auth = || Auth::Bearer("token".into());
    assert!(HttpTransport::new("http://atomic.place", auth()).is_err());
    assert!(HttpTransport::new("https://atomic.place", auth()).is_ok());
    assert!(HttpTransport::new("http://localhost:3030", auth()).is_ok());
}
