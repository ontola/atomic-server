//! The Iroh secret key of this device, kept in its store so the NodeID stays
//! the same over restarts.
//!
//! A store that is copied to another computer (macOS Migration Assistant)
//! takes the key along, and two devices under one NodeID make pairing and sync
//! unreliable. So an app on somebody's own computer also keeps the
//! [fingerprint](super::machine) of the computer its key belongs to, and a
//! copy makes a new key. A server passes no fingerprint and keeps its key: its
//! data folder is moved on purpose, and a container gets a new machine id each
//! time it is recreated.

use super::machine::Fingerprint;
use crate::{
    db::trees::{Method, Operation, Tree},
    Db,
};
use iroh::{Endpoint, EndpointAddr, EndpointId, SecretKey};
use std::{future::Future, time::Duration};

pub(super) const IROH_SECRET_KEY: &[u8] = b"_iroh_secret_key";
const KEY_MACHINE: &[u8] = b"_iroh_secret_key_machine";

/// The most a start waits to find out whether another device has our key.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// A device that is online publishes its address every five minutes (iroh's
/// `DEFAULT_REPUBLISH_INTERVAL`).
const ONLINE_IF_PUBLISHED_WITHIN: Duration = Duration::from_secs(11 * 60);

/// The computer the stored key belongs to.
struct KeyMachine {
    fingerprint: Fingerprint,
    /// The key was made on this computer. False for a key from before the
    /// fingerprint was kept: the store may have been copied by then.
    made_here: bool,
}

impl KeyMachine {
    fn read(store: &Db) -> Option<Self> {
        let bytes = store.kv.get(Tree::PluginMeta, KEY_MACHINE).ok()??;
        let (made_here, fingerprint) = bytes.split_first()?;
        Some(Self {
            fingerprint: fingerprint.try_into().ok()?,
            made_here: *made_here == 1,
        })
    }

    fn write(&self) -> Operation {
        let mut value = vec![u8::from(self.made_here)];
        value.extend(self.fingerprint);
        insert(KEY_MACHINE, value)
    }
}

fn insert(key: &[u8], value: Vec<u8>) -> Operation {
    Operation {
        tree: Tree::PluginMeta,
        method: Method::Insert,
        key: key.to_vec(),
        val: Some(value),
    }
}

/// The key to start with on the computer `machine`; `None` when that is not
/// known or does not matter, and then a stored key is always kept. `published`
/// says where a NodeID is online now ([`recently_published`]).
pub(super) async fn load<F>(
    store: &Db,
    machine: Option<Fingerprint>,
    published: impl FnOnce(Endpoint, EndpointId) -> F,
) -> SecretKey
where
    F: Future<Output = Option<EndpointAddr>>,
{
    let Some(key) = stored(store) else {
        return create(store, machine);
    };
    let Some(fingerprint) = machine else {
        return key;
    };
    match KeyMachine::read(store) {
        Some(known) if known.fingerprint != fingerprint => {
            tracing::info!("This data was copied from another computer; making a new node key");
            return create(store, machine);
        }
        Some(known) if known.made_here => return key,
        _ => {}
    }
    let shared = another_device_answers(key.public(), published).await;
    if shared {
        tracing::info!("Another device is online with this node key; making a new one");
        return create(store, machine);
    }
    save(
        store,
        &[KeyMachine {
            fingerprint,
            made_here: false,
        }
        .write()],
    );
    key
}

fn stored(store: &Db) -> Option<SecretKey> {
    let bytes = store.kv.get(Tree::PluginMeta, IROH_SECRET_KEY).ok()??;
    // Same 32-byte Ed25519 seed as iroh 0.35 wrote, so the NodeID (its public
    // key) is unchanged across the upgrade.
    Some(SecretKey::from_bytes(&bytes.try_into().ok()?))
}

/// Sign `message` with the stored key. Gives the NodeID, which is the public
/// key to check with, and the signature; `None` when there is no key yet.
pub(super) fn sign(store: &Db, message: &[u8]) -> Option<(EndpointId, [u8; 64])> {
    let key = stored(store)?;
    Some((key.public(), key.sign(message).to_bytes()))
}

fn create(store: &Db, machine: Option<Fingerprint>) -> SecretKey {
    let key = SecretKey::generate();
    let mut operations = vec![insert(IROH_SECRET_KEY, key.to_bytes().to_vec())];
    operations.extend(machine.map(|fingerprint| {
        KeyMachine {
            fingerprint,
            made_here: true,
        }
        .write()
    }));
    save(store, &operations);
    key
}

/// Durable at once: other writes are not (`Durability::None`), and redb rolls
/// them back when the app is killed. A key lost that way is a new NodeID at
/// every start, a stranger to every paired device.
fn save(store: &Db, operations: &[Operation]) {
    if let Err(e) = store.kv.apply_durable_batch(operations) {
        tracing::error!("Could not store the node key: {e}");
    }
}

/// Whether another device is online with the key of `id`. Asked before our own
/// endpoint is up, and only a completed handshake counts, which proves that
/// whoever answered holds the key: a relay that still lists an app that was
/// closed or crashed proves nothing.
async fn another_device_answers<F>(
    id: EndpointId,
    published: impl FnOnce(Endpoint, EndpointId) -> F,
) -> bool
where
    F: Future<Output = Option<EndpointAddr>>,
{
    // With a key of its own, and published nowhere.
    let builder = Endpoint::builder(iroh::endpoint::presets::Minimal)
        .relay_mode(iroh::endpoint::default_relay_mode());
    let Ok(endpoint) = builder.bind().await else {
        return false;
    };
    let answered = tokio::time::timeout(PROBE_TIMEOUT, async {
        let addr = published(endpoint.clone(), id).await?;
        endpoint.connect(addr, super::peer::ATOMIC_ALPN).await.ok()
    })
    .await
    .is_ok_and(|connection| connection.is_some());
    // Closing can take a moment; the start does not wait for it.
    tokio::spawn(async move { endpoint.close().await });
    answered
}

/// Where the device `id` is online, if it published its address lately. Saves
/// a dial that can only time out when no device is there.
pub(super) async fn recently_published(endpoint: Endpoint, id: EndpointId) -> Option<EndpointAddr> {
    use iroh::{address_lookup as lookup, endpoint_info::EndpointInfo};

    let relay = if iroh::endpoint::force_staging_infra() {
        lookup::N0_DNS_PKARR_RELAY_STAGING
    } else {
        lookup::N0_DNS_PKARR_RELAY_PROD
    };
    let client = lookup::PkarrRelayClient::new(
        relay.parse().ok()?,
        endpoint.tls_config().clone(),
        endpoint.dns_resolver().ok()?.clone(),
    );
    let packet = client.resolve(id).await.ok()?;
    let published = Duration::from_micros(packet.timestamp().as_micros());
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    if now.saturating_sub(published) > ONLINE_IF_PUBLISHED_WITHIN {
        return None;
    }
    let info = EndpointInfo::from_pkarr_signed_packet(&packet).ok()?;
    Some(info.into_endpoint_addr())
}

#[cfg(test)]
mod tests {
    use super::*;

    const THIS: Option<Fingerprint> = Some([1; 32]);
    const OTHER: Option<Fingerprint> = Some([2; 32]);

    async fn offline(_: Endpoint, _: EndpointId) -> Option<EndpointAddr> {
        None
    }

    async fn never_asked(_: Endpoint, _: EndpointId) -> Option<EndpointAddr> {
        panic!("this store is known to belong to this computer or to another one")
    }

    /// A store from before the fingerprint was kept, and its NodeID.
    async fn existing_store(name: &str) -> (Db, EndpointId) {
        let store = Db::init_temp(name).await.unwrap();
        let id = load(&store, None, never_asked).await.public();
        (store, id)
    }

    /// Another device that is online with `key`, on this computer only.
    async fn device_with(key: SecretKey) -> (Endpoint, EndpointAddr) {
        crate::client::install_default_crypto_provider();
        let device = Endpoint::builder(iroh::endpoint::presets::Minimal)
            .relay_mode(iroh::RelayMode::Disabled)
            .secret_key(key)
            .alpns(vec![super::super::peer::ATOMIC_ALPN.to_vec()])
            .bind()
            .await
            .unwrap();
        let accepting = device.clone();
        tokio::spawn(async move {
            while let Some(incoming) = accepting.accept().await {
                tokio::spawn(async move {
                    if let Ok(connection) = incoming.await {
                        connection.closed().await;
                    }
                });
            }
        });
        let addr = device.addr();
        (device, addr)
    }

    #[tokio::test]
    async fn a_new_store_keeps_its_key_on_its_own_computer() {
        let store = Db::init_temp("node_key_new").await.unwrap();
        let id = load(&store, THIS, never_asked).await.public();
        assert_eq!(load(&store, THIS, never_asked).await.public(), id);

        // Another name for the computer is not another computer.
        super::super::peer::set_device_name(&store, "Renamed");
        assert_eq!(load(&store, THIS, never_asked).await.public(), id);
        // Neither is a machine id that cannot be read, this time or ever.
        assert_eq!(load(&store, None, never_asked).await.public(), id);
        assert_eq!(load(&store, THIS, never_asked).await.public(), id);
    }

    #[tokio::test]
    async fn a_store_from_another_computer_gets_a_key_of_its_own_once() {
        let store = Db::init_temp("node_key_copied").await.unwrap();
        let original = load(&store, OTHER, never_asked).await.public();
        let copy = load(&store, THIS, never_asked).await.public();
        assert_ne!(copy, original);
        assert_eq!(load(&store, THIS, never_asked).await.public(), copy);
    }

    #[tokio::test]
    async fn an_existing_key_that_another_device_uses_is_replaced() {
        let (store, id) = existing_store("node_key_shared").await;
        let (_other, addr) = device_with(stored(&store).unwrap()).await;

        let own = load(&store, THIS, |_, asked| async move {
            assert_eq!(asked, id);
            Some(addr)
        })
        .await
        .public();
        assert_ne!(own, id);
        assert_eq!(load(&store, THIS, never_asked).await.public(), own);
    }

    #[tokio::test]
    async fn an_existing_key_stays_while_no_other_device_answers() {
        let (store, id) = existing_store("node_key_alone").await;
        assert_eq!(load(&store, THIS, offline).await.public(), id);

        // The address of an app that was closed.
        let (closed, addr) = device_with(stored(&store).unwrap()).await;
        closed.close().await;
        let gone = |_, _| async move { Some(addr) };
        assert_eq!(load(&store, THIS, gone).await.public(), id);

        // Somebody else's device, now at that address.
        let (_stranger, mut addr) = device_with(SecretKey::generate()).await;
        addr.id = id;
        let reused = |_, _| async move { Some(addr) };
        assert_eq!(load(&store, THIS, reused).await.public(), id);

        // Every start asks again, so a copy that is online later is noticed.
        let (_other, addr) = device_with(stored(&store).unwrap()).await;
        let online = |_, _| async move { Some(addr) };
        assert_ne!(load(&store, THIS, online).await.public(), id);
    }

    #[tokio::test]
    async fn an_existing_store_that_is_copied_later_is_noticed_offline() {
        let (store, id) = existing_store("node_key_copied_later").await;
        assert_eq!(load(&store, THIS, offline).await.public(), id);
        assert_ne!(load(&store, OTHER, never_asked).await.public(), id);
    }
}
