//! App streams: an app's own traffic (messages and datagrams) to another
//! device of the drive, on the Iroh endpoint this store's peer runs. See
//! `atomic_lib::sync::app_stream`. Media goes in datagrams; control and
//! status in messages.
//!
//! Native only: in the browser there is no Iroh endpoint, and every call
//! fails (or, for the streams, ends at once).

use super::error::AtomicError;
use super::resources::AtomicStore;
use crate::frb_generated::StreamSink;
use flutter_rust_bridge::frb;

#[cfg(not(target_arch = "wasm32"))]
use atomic_lib::sync::app_stream;
#[cfg(not(target_arch = "wasm32"))]
type Inner = std::sync::Arc<atomic_lib::sync::app_stream::AppConnection>;
#[cfg(target_arch = "wasm32")]
type Inner = std::sync::Arc<Unsupported>;

/// Stands in for a connection in the browser build; never constructed.
#[cfg(target_arch = "wasm32")]
#[frb(ignore)]
pub struct Unsupported {
    pub peer_node: String,
    pub peer_agent: String,
    pub drive: String,
    pub channel: String,
}

#[cfg(target_arch = "wasm32")]
fn unsupported() -> AtomicError {
    AtomicError::invalid("App streams need the native build (Iroh)")
}

/// One authenticated connection to a device of the drive.
#[frb(opaque)]
pub struct AppStream {
    pub(crate) inner: Inner,
}

impl AtomicStore {
    /// Open `channel` on device `node_id`, for this handle's drive, as this
    /// store's agent. Needs [`AtomicStore::start_peer`] first. The other
    /// device must [`AtomicStore::app_listen`] on the same channel, and this
    /// agent must be able to read the drive there.
    pub async fn app_dial(
        &self,
        node_id: String,
        channel: String,
    ) -> Result<AppStream, AtomicError> {
        let drive = self
            .drive()
            .ok_or_else(|| AtomicError::invalid("No drive on this handle"))?;
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (node_id, channel, drive);
            Err(unsupported())
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let inner = app_stream::dial(&self.db, &node_id, &drive, &channel).await?;
            Ok(AppStream {
                inner: std::sync::Arc::new(inner),
            })
        }
    }

    /// Accept connections on `channel`. Each arrives authenticated (an agent
    /// that may read one of this store's drives). Replaces an earlier listener
    /// on the same channel, whose stream then ends.
    pub async fn app_listen(&self, channel: String, sink: StreamSink<AppStream>) {
        #[cfg(target_arch = "wasm32")]
        let _ = (channel, sink);
        #[cfg(not(target_arch = "wasm32"))]
        listen_native(channel, sink);
    }

    /// Stop accepting connections on `channel`. Open ones stay open.
    #[frb(sync)]
    pub fn app_unlisten(&self, channel: String) {
        #[cfg(not(target_arch = "wasm32"))]
        app_stream::unlisten(&channel);
        #[cfg(target_arch = "wasm32")]
        let _ = channel;
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn listen_native(channel: String, sink: StreamSink<AppStream>) {
    let mut incoming = app_stream::listen(&channel);
    tokio::spawn(async move {
        while let Some(conn) = incoming.recv().await {
            let stream = AppStream {
                inner: std::sync::Arc::new(conn),
            };
            if sink.add(stream).is_err() {
                break;
            }
        }
    });
}

impl AppStream {
    /// The other device's node id.
    #[frb(sync, getter)]
    pub fn peer_node(&self) -> String {
        self.inner.peer_node.clone()
    }

    /// The agent the other device proved (on the dialing side: our own).
    #[frb(sync, getter)]
    pub fn peer_agent(&self) -> String {
        self.inner.peer_agent.clone()
    }

    /// The drive the connection is for.
    #[frb(sync, getter)]
    pub fn drive(&self) -> String {
        self.inner.drive.clone()
    }

    #[frb(sync, getter)]
    pub fn channel(&self) -> String {
        self.inner.channel.clone()
    }

    /// Send one message on the reliable, ordered stream.
    pub async fn send_message(&self, data: Vec<u8>) -> Result<(), AtomicError> {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = data;
            Err(unsupported())
        }
        #[cfg(not(target_arch = "wasm32"))]
        Ok(self.inner.send_message(&data).await?)
    }

    /// The messages the other side sends. Ends when it closes the stream or
    /// the connection is lost. Call once.
    pub async fn messages(&self, sink: StreamSink<Vec<u8>>) {
        #[cfg(target_arch = "wasm32")]
        let _ = sink;
        #[cfg(not(target_arch = "wasm32"))]
        {
            let inner = self.inner.clone();
            tokio::spawn(async move {
                while let Ok(Some(message)) = inner.recv_message().await {
                    if sink.add(message).is_err() {
                        break;
                    }
                }
            });
        }
    }

    /// Send a datagram: unreliable and unordered, for media. Fails when the
    /// connection is gone or the datagram is too large.
    #[frb(sync)]
    pub fn send_datagram(&self, data: Vec<u8>) -> Result<(), AtomicError> {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = data;
            Err(unsupported())
        }
        #[cfg(not(target_arch = "wasm32"))]
        Ok(self.inner.send_datagram(data)?)
    }

    /// The datagrams the other side sends. Ends with the connection. Call once.
    pub async fn datagrams(&self, sink: StreamSink<Vec<u8>>) {
        #[cfg(target_arch = "wasm32")]
        let _ = sink;
        #[cfg(not(target_arch = "wasm32"))]
        {
            let inner = self.inner.clone();
            tokio::spawn(async move {
                while let Ok(datagram) = inner.read_datagram().await {
                    if sink.add(datagram).is_err() {
                        break;
                    }
                }
            });
        }
    }

    /// Largest datagram the path takes now; null when the peer takes none.
    #[frb(sync)]
    pub fn max_datagram_size(&self) -> Option<u32> {
        #[cfg(target_arch = "wasm32")]
        return None;
        #[cfg(not(target_arch = "wasm32"))]
        self.inner.max_datagram_size().map(|n| n as u32)
    }

    /// Round-trip time in milliseconds; null while no path is in use.
    #[frb(sync)]
    pub fn rtt_ms(&self) -> Option<u32> {
        #[cfg(target_arch = "wasm32")]
        return None;
        #[cfg(not(target_arch = "wasm32"))]
        self.inner.rtt().map(|t| t.as_millis() as u32)
    }

    /// Close the connection.
    #[frb(sync)]
    pub fn close(&self) {
        #[cfg(not(target_arch = "wasm32"))]
        self.inner.close();
    }

    /// Completes when the connection closes (by either side, or because the
    /// other device went away), with the reason.
    pub async fn closed(&self) -> String {
        #[cfg(target_arch = "wasm32")]
        return "unsupported".to_string();
        #[cfg(not(target_arch = "wasm32"))]
        self.inner.closed().await
    }
}
