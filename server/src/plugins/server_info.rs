//! Endpoint: describes the node you are talking to.
//!
//! This replaces the ad-hoc `/node-info` and `/iroh-node-id` JSON handlers. Those
//! returned bespoke JSON shapes that only our own data-browser could read, and
//! that nothing in the ontology described. A node is a thing worth naming, so it
//! is a [`urls::SERVER`] resource like anything else: self-describing, readable
//! by any Atomic client, and reachable through the normal store.
//!
//! The `managed` / `portalUrl` values are owned by [`crate::appstate::AppState`],
//! so the handler closes over them at registration time.

use std::sync::{atomic::AtomicBool, Arc, RwLock};

use atomic_lib::{
    endpoints::{BoxFuture, Endpoint, HandleGetContext},
    errors::AtomicResult,
    storelike::ResourceResponse,
    urls, Db, Resource, Value,
};

type PeerState = (
    String,
    Option<String>,
    bool,
    Option<i64>,
    Option<u32>,
    Option<u32>,
);

/// The node facts that live in AppState rather than in the store.
#[derive(Clone)]
pub struct ServerInfo {
    /// True if this node reports to a control plane. Flipped by the managed-node
    /// wrapper via `serve_with_hook`; the open server is always self-hosted.
    pub managed: Arc<AtomicBool>,
    /// The portal a managed node is administered from, learned from the control plane.
    pub managed_dashboard_url: Arc<RwLock<Option<String>>>,
    /// The Drive served as this server's front page (`ATOMIC_HOME_DRIVE`), if any.
    ///
    /// The browser learns this from the injected HTML rather than from here —
    /// it must know before the first render. This is for every other client:
    /// the desktop app, the SaaS portal, scripts asking "what does `/` show?".
    pub home_drive: Option<String>,
    /// Who may create a new Drive here. The welcome screen reads this to decide
    /// whether offering "create account" would be offering something that
    /// works.
    pub host_mode: crate::host_mode::HostModeConfig,
    /// Where MCP clients should connect: a gateway's `/mcp` when one serves
    /// this node under its own name (`--mcp-public-origin`). Absent otherwise,
    /// and the app falls back to this server's own `/mcp`.
    pub mcp_url: Option<String>,
    /// Whether `ATOMIC_DOMAIN` names this server on the internet, rather than
    /// `localhost` or an IP address. See [`domain_is_public`].
    pub public_domain: bool,
}

/// True unless `domain` is `localhost` (or a `*.localhost` name) or an IP
/// address: a server without a domain of its own. Such a server is reached by
/// its address, and that says nothing a person recognises, so `/server` names
/// the computer instead.
pub fn domain_is_public(domain: &str) -> bool {
    let host = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    let bare = host.trim_start_matches('[').trim_end_matches(']');

    !(host == "localhost"
        || host.ends_with(".localhost")
        || bare.parse::<std::net::IpAddr>().is_ok())
}

pub fn server_info_endpoint(info: ServerInfo) -> Endpoint {
    Endpoint::builder("/server")
        .description(
            "Describes this server node: its version, peer-to-peer node ID, and whether it is managed.",
        )
        .handle(move |context| handle_get(context, info.clone()))
        .build()
}

/// The devices this node syncs with directly, as nested resources.
///
/// A client is not a node: a browser tab cannot see who its server is paired
/// with, and so cannot show the phone that just paired with it. The node knows
/// — it logged the introduction — so it says.
///
/// Both the peers connected right now and the ones this node would dial again.
/// The union matters: a device that dials *us* is never written to the
/// known-peers table (F9 — an unsolicited connection has not earned a
/// permanent reconnect slot), so a phone that just paired appears only in the
/// live list. Listing known peers alone would answer "nobody is here" to the
/// person watching their phone connect.
///
/// Node-local state, not resources in a drive, so it is built per request.
fn peer_resources(store: &Db) -> Vec<atomic_lib::values::SubResource> {
    let live = atomic_lib::sync::peer::live_peer_ids();
    let known = atomic_lib::sync::peer::get_known_peers(store);

    // (node id, name, live, last synced). `last_synced` is already tracked on
    // the stored peer; reporting it is what lets a device card say when it last
    // exchanged anything instead of only whether a socket is open. "Connected"
    // alone cannot distinguish a healthy link from one that has moved nothing.
    let mut seen: Vec<PeerState> = Vec::new();

    let stored_for = |id: &str| -> Option<&atomic_lib::sync::peer::KnownPeer> {
        known
            .iter()
            .find(|p| atomic_lib::sync::peer::normalize_node_id(&p.node_id) == id)
    };

    for id in &live {
        let name = atomic_lib::sync::peer::live_peer_name(id).or_else(|| {
            known
                .iter()
                .find(|p| atomic_lib::sync::peer::normalize_node_id(&p.node_id) == *id)
                .map(|p| p.name.clone())
                .filter(|n| !n.is_empty())
        });
        let stored = stored_for(id);
        seen.push((
            id.clone(),
            name,
            true,
            stored.and_then(|p| p.last_synced),
            stored.and_then(|p| p.last_sent),
            stored.and_then(|p| p.last_received),
        ));
    }

    for peer in &known {
        let id = atomic_lib::sync::peer::normalize_node_id(&peer.node_id);

        if seen.iter().any(|(known_id, ..)| known_id == &id) {
            continue;
        }

        let name = Some(peer.name.clone()).filter(|n| !n.is_empty());
        seen.push((
            id,
            name,
            false,
            peer.last_synced,
            peer.last_sent,
            peer.last_received,
        ));
    }

    seen.into_iter()
        .map(
            |(node_id, name, is_live, last_synced, last_sent, last_received)| {
                let mut propvals = atomic_lib::resources::PropVals::new();
                propvals.insert(urls::IS_A.into(), vec![urls::PEER.to_string()].into());
                propvals.insert(
                    urls::PEER_NODE_ID.into(),
                    Value::String(atomic_lib::identifiers::node_subject(&node_id)),
                );

                if let Some(name) = name {
                    propvals.insert(urls::PEER_DEVICE_NAME.into(), Value::String(name));
                }

                propvals.insert(urls::PEER_LIVE.into(), Value::Boolean(is_live));

                if let Some(last_synced) = last_synced {
                    propvals.insert(urls::PEER_LAST_SEEN.into(), Value::Timestamp(last_synced));
                }

                // What the last sync moved, each way. A timestamp plus
                // "Connected" still cannot distinguish a link carrying data
                // from one being refused every subject; these can.
                if let Some(sent) = last_sent {
                    propvals.insert(urls::PEER_LAST_SENT.into(), Value::Integer(sent as i64));
                }

                if let Some(received) = last_received {
                    propvals.insert(
                        urls::PEER_LAST_RECEIVED.into(),
                        Value::Integer(received as i64),
                    );
                }

                atomic_lib::values::SubResource::Nested(propvals)
            },
        )
        .collect()
}

/// What `/server` answers to "will you take a new Drive from me".
///
/// An open node says yes to everyone. A gated node says yes to its owner and
/// to the members of its member drive, by asking the same question a new Drive
/// is admitted with. The app offers only the servers that say yes, so the
/// public answer would hide this one from the people whose Drive it takes.
fn accepts_new_drives_for(
    store: &Db,
    host_mode: &crate::host_mode::HostModeConfig,
    agent: &atomic_lib::agents::ForAgent,
) -> bool {
    use atomic_lib::Storelike;

    // The Drive does not exist yet, and an owner's node does not look at its
    // name: who is asking decides.
    host_mode.mode.accepts_new_drives() || store.may_enroll_drive("", agent)
}

fn handle_get(
    context: HandleGetContext<'_>,
    info: ServerInfo,
) -> BoxFuture<'_, AtomicResult<ResourceResponse>> {
    Box::pin(async move {
        let HandleGetContext { subject, .. } = context;

        // `set_unsafe` rather than `set`: the latter validates each value against
        // the Property resource in the store, and a store seeded before these
        // properties existed doesn't have them — so a node would answer "who are
        // you?" with a 500 until someone ran ATOMIC_REPOPULATE_DEFAULTS. The
        // datatypes are known statically here, and this resource is synthesized
        // per request and never committed, so there is nothing to validate against.
        let mut resource = Resource::new(subject.to_string());
        resource.set_unsafe(urls::IS_A.into(), vec![urls::SERVER.to_string()].into())?;
        resource.set_unsafe(
            urls::SERVER_VERSION.into(),
            Value::String(env!("CARGO_PKG_VERSION").into()),
        )?;

        // A gated node's device list is an inventory of the owner's machines and
        // a set of dial targets. The owner's own session still sees it — that is
        // what the Sync page and the pairing QR are built on — but a stranger
        // who can reach the origin has no business enumerating it.
        //
        // This hides a listing, it does not stand in for a check: someone who
        // learns the node ID elsewhere can still attempt a connection, and gets
        // refused by admission rather than by obscurity.
        let hide_node_inventory = info.host_mode.is_owner_mode()
            && matches!(context.for_agent, atomic_lib::agents::ForAgent::Public);

        if !hide_node_inventory {
            // Absent rather than null: a node with no p2p transport has no node ID.
            if let Some(node_id) = atomic_lib::sync::peer::get_node_id() {
                resource.set_unsafe(
                    urls::SERVER_NODE_ID.into(),
                    Value::String(atomic_lib::identifiers::node_subject(node_id)),
                )?;
            }

            let peers = peer_resources(context.store);

            if !peers.is_empty() {
                resource.set_unsafe(urls::SERVER_PEERS.into(), Value::ResourceArray(peers))?;
            }
        }

        // Said plainly and unconditionally, including on an open node: a client
        // that cannot tell "open" from "too old to say" would have to guess, and
        // the safe guess (assume gated) would hide account creation on every
        // node that predates this.
        resource.set_unsafe(
            urls::SERVER_HOST_MODE.into(),
            Value::String(info.host_mode.mode.as_str().to_string()),
        )?;
        resource.set_unsafe(
            urls::SERVER_ACCEPTS_NEW_DRIVES.into(),
            Value::Boolean(accepts_new_drives_for(
                context.store,
                &info.host_mode,
                context.for_agent,
            )),
        )?;
        resource.set_unsafe(
            urls::SERVER_OWNER_SET.into(),
            Value::Boolean(info.host_mode.owner_agent.is_some()),
        )?;

        // This computer's name, so a client can say "IRO" rather than
        // "192.168.1.5:9883" for a server without a domain. Privacy: the
        // fallback is the OS hostname, which a public, domain-hosted server
        // must not leak to anyone who asks. So publish it only when the server
        // has no public domain (`ATOMIC_DOMAIN` is localhost or an IP address),
        // or when the operator chose a name (`--device-name` /
        // `ATOMIC_DEVICE_NAME`, persisted), which is meant to be shown.
        let chosen_name = !atomic_lib::sync::peer::get_device_name(context.store)
            .trim()
            .is_empty();

        if chosen_name || !info.public_domain {
            resource.set_unsafe(
                urls::NAME.into(),
                Value::String(atomic_lib::sync::peer::effective_device_name(context.store)),
            )?;
        }

        let managed = info.managed.load(std::sync::atomic::Ordering::Relaxed);
        resource.set_unsafe(urls::SERVER_MANAGED.into(), Value::Boolean(managed))?;

        let portal_url = info
            .managed_dashboard_url
            .read()
            .ok()
            .and_then(|guard| guard.clone());

        if let Some(portal_url) = portal_url {
            resource.set_unsafe(urls::SERVER_PORTAL_URL.into(), Value::String(portal_url))?;
        }

        if let Some(mcp_url) = info.mcp_url.clone() {
            resource.set_unsafe(urls::SERVER_MCP_URL.into(), Value::String(mcp_url))?;
        }

        if let Some(home_drive) = info.home_drive.clone() {
            resource.set_unsafe(
                urls::SERVER_HOME_DRIVE.into(),
                Value::AtomicUrl(home_drive.into()),
            )?;
        }

        Ok(resource.into())
    })
}

#[cfg(test)]
mod tests {
    use super::accepts_new_drives_for;
    use crate::host_mode::{install_policy, resolve, with_member_drive};
    use atomic_lib::{agents::ForAgent, urls, Db, Resource, Storelike};

    const OWNER: &str = "atomic:agent:RqPwpgHv-PK7Pnz_dVab8hmHjYnvTL1YrlVa6L9G9Zg";
    const MEMBER: &str = "atomic:agent:memberkey";
    const STRANGER: &str = "atomic:agent:strangerkey";
    const MEMBER_DRIVE: &str = "atomic:drivekey";

    fn agent(subject: &str) -> ForAgent {
        ForAgent::AgentSubject(atomic_lib::Subject::from_raw(subject, None))
    }

    #[tokio::test]
    async fn an_open_node_takes_a_new_drive_from_anyone() {
        let db = Db::init_temp("server_info_open").await.unwrap();
        let open = resolve(None, None).unwrap();
        install_policy(&db, &open).await;

        assert!(accepts_new_drives_for(&db, &open, &ForAgent::Public));
        assert!(accepts_new_drives_for(&db, &open, &agent(STRANGER)));
    }

    #[tokio::test]
    async fn a_gated_node_says_yes_to_its_owner_only() {
        let db = Db::init_temp("server_info_owner").await.unwrap();
        let gated = resolve(None, Some(OWNER)).unwrap();
        install_policy(&db, &gated).await;

        assert!(accepts_new_drives_for(&db, &gated, &agent(OWNER)));
        // The same owner in the older spelling is the same owner.
        let did = OWNER.replace("atomic:", "did:ad:");
        assert!(accepts_new_drives_for(&db, &gated, &agent(&did)));
        assert!(!accepts_new_drives_for(&db, &gated, &agent(STRANGER)));
        assert!(!accepts_new_drives_for(&db, &gated, &ForAgent::Public));
    }

    #[tokio::test]
    async fn a_gated_node_says_yes_to_the_members_of_its_member_drive() {
        let db = Db::init_temp("server_info_members").await.unwrap();
        let gated = with_member_drive(
            resolve(None, Some(OWNER)).unwrap(),
            None,
            Some(MEMBER_DRIVE),
        )
        .unwrap();
        install_policy(&db, &gated).await;
        // Public as well, which must not make everyone a member.
        let mut drive = Resource::new(MEMBER_DRIVE.to_string());
        for (right, who) in [(urls::READ, urls::PUBLIC_AGENT), (urls::WRITE, MEMBER)] {
            drive
                .set_unsafe(right.into(), vec![who.to_string()].into())
                .unwrap();
        }
        db.add_resource_opts(&drive, false, true, true)
            .await
            .unwrap();

        assert!(accepts_new_drives_for(&db, &gated, &agent(MEMBER)));
        assert!(accepts_new_drives_for(&db, &gated, &agent(OWNER)));
        assert!(!accepts_new_drives_for(&db, &gated, &agent(STRANGER)));
        assert!(!accepts_new_drives_for(&db, &gated, &ForAgent::Public));
    }
}
