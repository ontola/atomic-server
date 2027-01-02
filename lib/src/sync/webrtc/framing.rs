//! Atomic frames over a data channel: a `u32` big-endian length, then the
//! frame, cut into messages of at most 16 KiB. The browser's twin is
//! `browser/lib/src/webrtc-transport.ts`.

use crate::sync::protocol::{tag::AGENT_LOG, MAX_AGENT_LOG_FRAME};
use bytes::{BufMut, BytesMut};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, Mutex, OwnedSemaphorePermit, Semaphore};
use webrtc::data_channel::{DataChannel, DataChannelEvent};

pub(super) const MAX_FRAME: usize = 16 * 1024 * 1024;
const MAX_MESSAGE: usize = 16 * 1024;

/// The largest frame a peer has to send before it is authenticated (its
/// `AUTH`). Until then no more than this is kept for it, and one key log
/// (`AGENT_LOG`), which can be needed to check that `AUTH`.
const MAX_FRAME_BEFORE_AUTH: usize = 8192;

/// Bytes the data channel may hold that the peer has not acknowledged.
/// Sending waits beyond this.
pub(super) const SEND_BUFFER: usize = 1024 * 1024;

/// A peer that accepts nothing for this long is gone, or both sides wait for
/// the other to read.
const SEND_STALL: Duration = Duration::from_secs(60);

/// Cuts a frame into the messages that carry it.
fn messages(frame: &[u8]) -> impl Iterator<Item = BytesMut> + '_ {
    let first = frame.len().min(MAX_MESSAGE - 4);
    let mut head = BytesMut::with_capacity(4 + first);
    head.put_u32(frame.len() as u32);
    head.put_slice(&frame[..first]);
    std::iter::once(head).chain(frame[first..].chunks(MAX_MESSAGE).map(BytesMut::from))
}

/// Puts messages back together into frames.
#[derive(Default)]
struct Decoder {
    /// The announced length and what arrived of it.
    partial: Option<(usize, Vec<u8>)>,
    /// A key log larger than the limit was let in, before authentication.
    took_log: bool,
}

impl Decoder {
    /// Takes one message; returns the frame it completes. A message never
    /// holds the end of one frame and the start of the next.
    fn push(&mut self, message: &[u8], max_frame: usize) -> Result<Option<Vec<u8>>, String> {
        let (length, mut data, rest) = match self.partial.take() {
            Some((length, data)) => (length, data, message),
            None => {
                let (head, rest) = message
                    .split_first_chunk::<4>()
                    .ok_or("Missing Atomic frame length")?;
                let length = u32::from_be_bytes(*head) as usize;
                let first_log = length > max_frame
                    && length <= MAX_AGENT_LOG_FRAME
                    && rest.first() == Some(&AGENT_LOG)
                    && !std::mem::replace(&mut self.took_log, true);
                if length == 0 || (length > max_frame && !first_log) {
                    return Err("Invalid Atomic frame size".into());
                }
                // Not reserved: the length is only a claim until it arrives.
                (length, Vec::new(), rest)
            }
        };
        if rest.len() > length - data.len() {
            return Err("Atomic frame overflow".into());
        }
        data.extend_from_slice(rest);
        if data.len() == length {
            return Ok(Some(data));
        }
        self.partial = Some((length, data));
        Ok(None)
    }
}

/// A received frame, and its share of the receive queue until it is dropped.
pub(super) struct Received {
    pub frame: Vec<u8>,
    _space: OwnedSemaphorePermit,
}

/// Frames over one open data channel.
pub(super) struct Framed {
    channel: Arc<dyn DataChannel>,
    /// Held for a whole frame, so frames never mix.
    sending: Mutex<()>,
    max_frame: AtomicUsize,
}

impl Framed {
    pub fn new(channel: Arc<dyn DataChannel>) -> Self {
        Self {
            channel,
            sending: Mutex::new(()),
            max_frame: AtomicUsize::new(MAX_FRAME_BEFORE_AUTH),
        }
    }

    /// Accept frames of the full size from now on.
    pub fn peer_authenticated(&self) {
        self.max_frame.store(MAX_FRAME, Ordering::Relaxed);
    }

    /// Sends one frame, waiting while the peer is behind. An error, or
    /// dropping the future halfway, leaves a cut frame: end the channel.
    pub async fn send(&self, frame: &[u8]) -> Result<(), String> {
        if frame.is_empty() || frame.len() > MAX_FRAME {
            return Err("Invalid Atomic frame size".into());
        }
        let _turn = self.sending.lock().await;
        for message in messages(frame) {
            tokio::time::timeout(SEND_STALL, self.channel.send(message))
                .await
                .map_err(|_| "The peer stopped reading")?
                .map_err(|e| format!("WebRTC channel is not open: {e}"))?;
        }
        Ok(())
    }

    /// Reads frames into `queue` until the channel closes. Runs beside the
    /// work the frames cause, because two peers that both send without
    /// reading would wait for each other. The queue holds 16 MiB; past that
    /// the channel is left unread and the peer slows down.
    pub async fn read_into(&self, queue: mpsc::UnboundedSender<Received>) -> Result<(), String> {
        let space = Arc::new(Semaphore::new(MAX_FRAME));
        let mut decoder = Decoder::default();
        while let Some(event) = self.channel.poll().await {
            match event {
                DataChannelEvent::OnMessage(message) => {
                    if message.is_string {
                        return Err("Expected binary Atomic frame".into());
                    }
                    let max = self.max_frame.load(Ordering::Relaxed);
                    let Some(frame) = decoder.push(&message.data, max)? else {
                        continue;
                    };
                    let _space = space
                        .clone()
                        .acquire_many_owned(frame.len() as u32)
                        .await
                        .map_err(|e| e.to_string())?;
                    if queue.send(Received { frame, _space }).is_err() {
                        break;
                    }
                }
                DataChannelEvent::OnError => return Err("WebRTC data channel failed".into()),
                DataChannelEvent::OnClosing | DataChannelEvent::OnClose => break,
                _ => {}
            }
        }
        if decoder.partial.is_some() {
            return Err("Truncated Atomic frame".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(decoder: &mut Decoder, frame: &[u8]) -> Vec<Vec<u8>> {
        messages(frame)
            .filter_map(|m| decoder.push(&m, MAX_FRAME).unwrap())
            .collect()
    }

    #[test]
    fn frames_of_every_size_survive_the_round_trip() {
        let mut decoder = Decoder::default();
        for size in [1, 16_379, 16_380, 16_381, 32_764, 32_765, 2_000_000] {
            let frame: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            assert!(messages(&frame).all(|m| !m.is_empty() && m.len() <= MAX_MESSAGE));
            assert_eq!(decode(&mut decoder, &frame), vec![frame]);
        }
    }

    #[test]
    fn the_wire_format_is_the_browsers() {
        let sent: Vec<_> = messages(&[7, 8, 9]).collect();
        assert_eq!(sent, vec![BytesMut::from(&[0, 0, 0, 3, 7, 8, 9][..])]);
        let long: Vec<_> = messages(&[1; 20_000]).map(|m| m.len()).collect();
        assert_eq!(long, vec![16_384, 3_620]);
    }

    #[test]
    fn refuses_bad_input_without_reserving_for_it() {
        let push = |message: &[u8]| Decoder::default().push(message, MAX_FRAME);
        assert!(push(&[]).is_err());
        assert!(push(&[0, 0, 1]).is_err());
        assert!(push(&[0, 0, 0, 0]).is_err(), "empty frame");
        assert!(push(&[0xff; 4]).is_err(), "4 GiB");
        assert!(push(&[0, 0, 0, 1, 1, 2]).is_err(), "more than announced");
        assert!(Decoder::default()
            .push(&[0, 0, 0x40, 0], MAX_FRAME_BEFORE_AUTH)
            .is_err());

        // One key log may come before the `AUTH`.
        let mut decoder = Decoder::default();
        let log = [0, 0, 0x40, 0, AGENT_LOG];
        assert_eq!(decoder.push(&log, MAX_FRAME_BEFORE_AUTH).unwrap(), None);
        let rest = [0; 0x3fff];
        let log = decoder.push(&rest, MAX_FRAME_BEFORE_AUTH).unwrap();
        assert_eq!(log.unwrap().len(), 0x4000);
        let again = [0, 0, 0x40, 0, AGENT_LOG];
        assert!(decoder.push(&again, MAX_FRAME_BEFORE_AUTH).is_err());
        assert!(Decoder::default()
            .push(&[0, 8, 0, 0, AGENT_LOG], MAX_FRAME_BEFORE_AUTH)
            .is_err());

        let mut decoder = Decoder::default();
        let claim = (MAX_FRAME as u32).to_be_bytes();
        assert_eq!(decoder.push(&claim, MAX_FRAME).unwrap(), None);
        assert_eq!(decoder.partial.unwrap().1.capacity(), 0);
    }
}
