//! A shared Cloud Vault for a drive: devices that are never online together
//! still get each other's changes, through sealed objects the account service
//! cannot read. See `atomic_lib::host::shared_vault::client`. Not the backup of
//! the signed-in person's own drives: that is `api::vault`.
//!
//! Native only: in the browser every call fails.

use super::app_stream::AppStream;
use super::error::AtomicError;
use super::resources::AtomicStore;
use flutter_rust_bridge::frb;

#[cfg(not(target_arch = "wasm32"))]
use atomic_lib::host::shared_vault::{client, exchange};

/// The linked account's session, as `AtomicAccountSessionStore` keeps it: a
/// device's token, or the cookie of an agent sign-in.
#[cfg(not(target_arch = "wasm32"))]
#[derive(serde::Deserialize)]
struct Session {
    origin: String,
    token: Option<String>,
    cookie: Option<String>,
}

/// The vault of a drive on this device.
pub struct SharedVaultInfo {
    /// The agent that holds the vault: the creator of the drive.
    pub owner: String,
    /// On the owner's device: who takes part besides the owner.
    pub writers: Vec<String>,
}

/// What one pass did.
pub struct SharedVaultReport {
    /// Objects of other devices that were applied.
    pub downloaded: u32,
    pub uploaded: bool,
    /// Sealed bytes sent and received, without HTTP overhead.
    pub bytes: u64,
    /// On the owner's devices that took part in the pairing: agents that were
    /// paired but may no longer write the drive. The vault is closed to them,
    /// and they keep the key until the owner pairs again with `replace`.
    pub former_writers: Vec<String>,
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn transport(session: &str) -> Result<client::HttpTransport, AtomicError> {
    // The parse error would name what is in the session.
    let session: Session = serde_json::from_str(session)
        .map_err(|_| AtomicError::invalid("Not an account session"))?;
    let auth = match (session.token, session.cookie) {
        (Some(token), _) => client::Auth::Bearer(token),
        (None, Some(cookie)) => client::Auth::Cookie(cookie),
        (None, None) => return Err(AtomicError::invalid("Not an account session")),
    };
    Ok(client::HttpTransport::new(&session.origin, auth)?)
}

#[cfg(target_arch = "wasm32")]
fn unsupported() -> AtomicError {
    AtomicError::invalid("A shared vault needs the native build")
}

impl AtomicStore {
    /// The channel a device listens on to be let in to a vault.
    #[frb(sync)]
    pub fn shared_vault_channel(&self) -> String {
        #[cfg(target_arch = "wasm32")]
        return String::new();
        #[cfg(not(target_arch = "wasm32"))]
        exchange::CHANNEL.to_string()
    }

    /// The shared vault of `drive` on this device, null when it has none.
    #[frb(sync)]
    pub fn shared_vault_info(&self, drive: String) -> Result<Option<SharedVaultInfo>, AtomicError> {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = drive;
            Ok(None)
        }
        #[cfg(not(target_arch = "wasm32"))]
        Ok(
            client::link(&self.db, &drive.as_str().into())?.map(|link| SharedVaultInfo {
                owner: link.owner,
                writers: link.writers,
            }),
        )
    }

    /// Stop using the vault of `drive` on this device. The stored objects and
    /// the other devices are untouched.
    #[frb(sync)]
    pub fn shared_vault_unlink(&self, drive: String) -> Result<(), AtomicError> {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = drive;
            Err(unsupported())
        }
        #[cfg(not(target_arch = "wasm32"))]
        Ok(client::unlink(&self.db, &drive.as_str().into())?)
    }

    /// Turn on a shared vault for `drive` with the devices behind `streams`
    /// (dialled on [`AtomicStore::shared_vault_channel`]). Only on a device of
    /// the drive's creator. Returns the agents that take part now. With
    /// `replace`, writers that are not among the devices lose access, and
    /// `streams` may be empty: then only the owner is left.
    pub async fn shared_vault_invite(
        &self,
        session: String,
        drive: String,
        streams: Vec<AppStream>,
        replace: bool,
    ) -> Result<Vec<String>, AtomicError> {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (session, drive, streams, replace);
            Err(unsupported())
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let http = transport(&session)?;
            let pipes: Vec<&dyn exchange::Pipe> = streams
                .iter()
                .map(|s| s.inner.as_ref() as &dyn exchange::Pipe)
                .collect();
            let drive = drive.as_str().into();
            Ok(exchange::invite(&self.db, &http, &drive, &pipes, replace).await?)
        }
    }

    /// Answer a device that dialled on [`AtomicStore::shared_vault_channel`].
    /// Returns the drive whose vault this device takes part in now.
    pub async fn shared_vault_answer(
        &self,
        session: String,
        stream: &AppStream,
    ) -> Result<String, AtomicError> {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (session, stream);
            Err(unsupported())
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let http = transport(&session)?;
            let inner = &stream.inner;
            Ok(exchange::answer(&self.db, &http, &inner.peer_agent, inner.as_ref()).await?)
        }
    }

    /// Fetch what others wrote to the vault of `drive` and bring what this
    /// device wrote. `changed`: this device may hold changes the vault lacks.
    /// Without it and without news this is one small request. After an error
    /// the next call brings what is still pending, whatever its `changed` says.
    pub async fn shared_vault_sync(
        &self,
        session: String,
        drive: String,
        changed: bool,
    ) -> Result<SharedVaultReport, AtomicError> {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (session, drive, changed);
            Err(unsupported())
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let http = transport(&session)?;
            let report = client::sync(&self.db, &http, &drive.as_str().into(), changed).await?;
            Ok(SharedVaultReport {
                downloaded: report.downloaded as u32,
                uploaded: report.uploaded,
                bytes: report.bytes,
                former_writers: report.former_writers,
            })
        }
    }
}
