//! A GET answered while the same socket carries a drive pull to a slow reader.
//!
//! Production, 21 Dec 2026: GETs took 6 s in the browser (up to 38 s) while
//! the server answered each in 16 ms. The server wrote a drive's whole pull
//! to the socket at once, so an answer sent after it reached the client only
//! after the last chunk. The server now writes a pull a writer turn at a
//! time (`PacedFrames` in `handlers/web_sockets.rs`), and other answers go
//! out in between.
//!
//! The reader here has a small receive buffer and reads about 2 MB/s, so the
//! socket pushes back the way a slow link does.
//!
//! Run: cargo test -p atomic-server --test it ws_paced_pull

use atomic_lib::{client::connected::Client, errors::AtomicResult, sync::protocol};
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;

use crate::common::{start_server, wait_for_server};

const FOLDERS: usize = 16;
/// The folders' text. Punctuation has no search terms: random letters are
/// indexed as long words, a key per three letters, which made one commit take
/// longer than the client waits for it on a busy CI runner.
const FILLER: &[u8] = b"!#$%&()*+,-./:;<=>?@[]^_`{|}~ ";
/// Bytes the reader takes per second.
const READ_BYTES_PER_SECOND: usize = 2_000_000;

#[tokio::test]
async fn a_get_is_answered_inside_a_large_pull() -> AtomicResult<()> {
    let port = start_server("ws_paced_pull");
    wait_for_server(port).await;
    let origin = format!("http://localhost:{port}");

    let client = Client::new(&origin).await?;
    let agent = client.new_agent("Puller").await?;
    let drive = client.new_public_drive(&agent, "Large drive").await?;
    let mut member = None;
    for i in 0..FOLDERS {
        let mut text = vec![0u8; 160_000];
        rand::thread_rng().fill_bytes(&mut text);
        for byte in &mut text {
            *byte = FILLER[*byte as usize % FILLER.len()];
        }
        let mut folder = client.new_resource(&drive)?;
        folder.set_name(&format!("Folder {i}"))?;
        folder.set_unsafe(
            atomic_lib::urls::DESCRIPTION.into(),
            atomic_lib::Value::String(String::from_utf8(text).unwrap()),
        )?;
        let subject = folder.save_remote(client.store()).await?;
        member.get_or_insert(subject);
    }
    let member = member.unwrap();

    // A small receive buffer, so the server's writes back up as on a slow link.
    let socket = tokio::net::TcpSocket::new_v4()?;
    socket.set_recv_buffer_size(16 * 1024)?;
    let stream = socket
        .connect(format!("127.0.0.1:{port}").parse().unwrap())
        .await?;
    let (mut ws, _) = tokio_tungstenite::client_async(format!("ws://localhost:{port}/ws"), stream)
        .await
        .map_err(|e| format!("ws handshake: {e}"))?;

    let next = async |ws: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>| loop {
        match ws.next().await {
            Some(Ok(Message::Binary(bin))) => return bin.to_vec(),
            Some(Ok(_)) => continue,
            other => panic!("socket ended: {other:?}"),
        }
    };

    let challenge = next(&mut ws).await;
    assert_eq!(challenge[0], protocol::tag::CHALLENGE);
    let nonce = protocol::decode_challenge(&challenge[1..])
        .unwrap()
        .to_string();
    let auth = protocol::encode_auth(&agent, &format!("{origin}#{nonce}"))?;
    ws.send(Message::Binary(auth.into())).await.unwrap();
    loop {
        let frame = next(&mut ws).await;
        assert_ne!(frame[0], protocol::tag::ERROR, "AUTH refused");
        if frame[0] == protocol::tag::AUTH_OK {
            break;
        }
    }

    let sync = protocol::encode_sync(&drive, "", &[], &std::collections::HashMap::new());
    ws.send(Message::Binary(sync.into())).await.unwrap();

    // Read the pull slowly; ask for one resource once the first chunk is in.
    let mut asked: Option<Instant> = None;
    let mut answered: Option<Duration> = None;
    let (mut pushed, mut pushed_after_answer) = (0, 0);
    let mut pull_bytes = 0;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(60), next(&mut ws))
            .await
            .expect("the pull stalled");
        tokio::time::sleep(Duration::from_secs_f64(
            frame.len() as f64 / READ_BYTES_PER_SECOND as f64,
        ))
        .await;
        match frame[0] {
            protocol::tag::SYNC_PUSH => {
                pull_bytes += frame.len();
                pushed += 1;
                if answered.is_some() {
                    pushed_after_answer += 1;
                }
                if asked.is_none() {
                    asked = Some(Instant::now());
                    let get = protocol::encode_get(7, &member);
                    ws.send(Message::Binary(get.into())).await.unwrap();
                }
                let push = protocol::decode_sync_push(&frame[1..]).unwrap();
                if push.last {
                    break;
                }
            }
            protocol::tag::UPDATE => {
                answered = Some(asked.expect("answered before asked").elapsed());
            }
            protocol::tag::SYNC_DIFF => pull_bytes += frame.len(),
            _ => {}
        }
    }

    let answered = answered.expect("the GET was answered only after the pull, or never");
    println!(
        "pull {pull_bytes} B; GET answered after {answered:?}, \
         {pushed_after_answer} SYNC_PUSH frames still followed"
    );
    // The whole pull takes the reader about 3 s. (6 MB: a creation signs a
    // Loro update, which holds each value once where a snapshot held it twice.)
    assert!(pull_bytes > 5_000_000, "pull was {pull_bytes} B");
    assert!(
        pushed_after_answer * 2 >= pushed,
        "the answer waited behind most of the pull ({pushed_after_answer} of {pushed} chunks after it)"
    );
    assert!(answered < Duration::from_secs(2), "{answered:?}");
    Ok(())
}
