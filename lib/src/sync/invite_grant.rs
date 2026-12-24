//! Honouring an invite on this device, without a server: the part that every
//! transport shares (`super::invite` over Iroh, `super::webrtc_link` over
//! WebRTC).
//!
//! It grants only when this node's own agent signed the invite and may still
//! write its target, so a device that merely stores a drive can never be
//! talked into sharing it.

use crate::{
    invite_token::{grant_rights, InviteToken},
    Db, Storelike,
};

/// What a person sees when the invite itself has run out.
pub const EXPIRED: &str = "This invite has expired. Ask for a new one.";

pub(crate) const DAMAGED: &str = "This invite is damaged. Ask for a new one.";

/// Grants `invitee` what the invite `raw` promises, when this device may: see
/// the module header. The caller has proved that `invitee` is who is asking.
/// Errors are plain sentences for the person.
pub(crate) async fn redeem_here(
    raw: &str,
    store: &Db,
    invitee: &str,
) -> Result<InviteToken, String> {
    let token = InviteToken::decode(raw).map_err(|_| DAMAGED)?;
    if token.check_expiry(crate::utils::now()).is_err() {
        return Err(EXPIRED.into());
    }
    token.check_peer_redemption().map_err(|e| e.to_string())?;
    let agent = store
        .get_default_agent()
        .map_err(|_| "This device has no account to share from.")?;
    if token.signer != agent.subject {
        return Err("This device did not make this invite, so it cannot accept it.".into());
    }
    if token.verify_signature(&agent.public_key).is_err() {
        return Err(DAMAGED.into());
    }
    if store.get_resource(&token.target.clone()).await.is_err() {
        return Err("This device does not have the shared drive.".into());
    }
    // The node's own agent may edit anything on its device, so its rights are
    // looked up without that: only what the drive itself grants counts.
    let shared = store.with_own_agent(None);
    if token.check_signer_may_write(&shared).await.is_err() {
        return Err("The person who made this invite can no longer share this.".into());
    }

    let target = token.target.to_string();
    let local = store.for_local_write(agent);
    // A write right is also a read right (the Share dialog lists writers as
    // readers), so no reader has to infer it.
    for write in [false, true] {
        if write && !token.write {
            continue;
        }
        if let Err(e) = grant_rights(invitee, &target, write, &local).await {
            tracing::warn!("[invite] could not grant {invitee} on {target}: {e}");
            return Err("Could not share this just now. Try again.".into());
        }
    }
    tracing::info!(
        "[invite] {invitee} may now {} {target}",
        if token.write { "edit" } else { "read" }
    );
    Ok(token)
}
