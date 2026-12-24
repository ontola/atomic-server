//! A once-a-minute line in the log with what the Iroh node did on the
//! network, to find out what keeps a phone's radio busy.
//!
//! Android only shows packets per app. This splits them up: Iroh's own
//! counters (data, disco pings, relay, STUN/QAD probes, net reports) and the
//! live-sync frames per tag. What the app sends that is not in here (mDNS,
//! portmapper, the app's other sockets) is the difference with Android's
//! numbers.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

/// How often a line is written.
pub const EVERY: Duration = Duration::from_secs(60);

static FRAMES: Mutex<BTreeMap<(bool, u8), (u64, u64)>> = Mutex::new(BTreeMap::new());
static DIALS: AtomicU64 = AtomicU64::new(0);

/// A live frame `out` (written) or in (read), by its tag byte.
pub fn frame(out: bool, tag: u8, bytes: usize) {
    let mut f = FRAMES.lock().unwrap_or_else(|e| e.into_inner());
    let e = f.entry((out, tag)).or_default();
    e.0 += 1;
    e.1 += bytes as u64;
}

/// A connect attempt that actually went out (not stopped by the dial gate).
pub fn dial() {
    DIALS.fetch_add(1, Ordering::Relaxed);
}

fn take_frames() -> String {
    let mut f = FRAMES.lock().unwrap_or_else(|e| e.into_inner());
    let s = f
        .iter()
        .map(|((out, tag), (n, b))| {
            format!("{}{:#04x}:{n}/{b}B", if *out { ">" } else { "<" }, tag)
        })
        .collect::<Vec<_>>()
        .join(" ");
    f.clear();
    s
}

/// Writes the line every [`EVERY`] until the endpoint is gone. The task holds
/// the endpoint, and with it its sockets: abort it when the endpoint closes.
pub fn spawn(endpoint: iroh::Endpoint) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut last: BTreeMap<&'static str, u64> = BTreeMap::new();
        loop {
            tokio::time::sleep(EVERY).await;
            if endpoint.is_closed() {
                return;
            }
            let m = endpoint.metrics();
            let ms = &m.magicsock;
            let nr = &m.net_report;
            let now: [(&'static str, u64); 24] = [
                ("send_v4", ms.send_ipv4.get()),
                ("send_v6", ms.send_ipv6.get()),
                ("send_relay", ms.send_relay.get()),
                ("send_relay_err", ms.send_relay_error.get()),
                ("send_data", ms.send_data.get()),
                ("recv_data_relay", ms.recv_data_relay.get()),
                ("recv_data_v4", ms.recv_data_ipv4.get()),
                ("recv_data_v6", ms.recv_data_ipv6.get()),
                ("recv_dgrams", ms.recv_datagrams.get()),
                ("disco_out_udp", ms.sent_disco_udp.get()),
                ("disco_out_relay", ms.sent_disco_relay.get()),
                ("disco_ping", ms.sent_disco_ping.get()),
                ("disco_pong", ms.sent_disco_pong.get()),
                ("disco_cmm", ms.sent_disco_call_me_maybe.get()),
                ("disco_in_udp", ms.recv_disco_udp.get()),
                ("disco_in_relay", ms.recv_disco_relay.get()),
                ("re_stun", ms.re_stun_calls.get()),
                ("link_change", ms.actor_link_change.get()),
                ("relay_conn_add", ms.num_relay_conns_added.get()),
                ("relay_home_change", ms.relay_home_change.get()),
                ("nodes_contacted", ms.nodes_contacted.get()),
                ("reports", nr.reports.get()),
                (
                    "stun_out",
                    nr.stun_packets_sent_ipv4.get() + nr.stun_packets_sent_ipv6.get(),
                ),
                (
                    "stun_in",
                    nr.stun_packets_recv_ipv4.get() + nr.stun_packets_recv_ipv6.get(),
                ),
            ];
            let mut parts = Vec::new();
            for (k, v) in now {
                let d = v.saturating_sub(*last.get(k).unwrap_or(&0));
                last.insert(k, v);
                if d > 0 {
                    parts.push(format!("{k}={d}"));
                }
            }
            tracing::info!(
                "[traffic] {}s: {} | live={} dials={} | frames {}",
                EVERY.as_secs(),
                parts.join(" "),
                super::peer::live_peer_count(),
                DIALS.swap(0, Ordering::Relaxed),
                take_frames(),
            );
        }
    })
}
