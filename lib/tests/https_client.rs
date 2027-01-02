//! HTTPS through the crate's own client, with ring as the only crypto library.
//! In a file of its own because the crypto provider and the trusted
//! certificates belong to the process. Runs with every feature set.
#![cfg(not(target_arch = "wasm32"))]

use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};
use tokio_rustls::{rustls, TlsAcceptor};

const BODY: &str = "reached over TLS";

struct Certificate {
    pem: String,
    config: rustls::ServerConfig,
}

/// A certificate for `localhost` that signed itself, made now.
fn self_signed() -> Certificate {
    let made = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
    // An explicit provider: the process default is what this test is about.
    #[allow(deprecated)] // ring on purpose, see `client::tls`
    let ring = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(ring)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![made.cert.der().clone()],
            rustls::pki_types::PrivateKeyDer::Pkcs8(made.signing_key.serialize_der().into()),
        )
        .unwrap();
    Certificate {
        pem: made.cert.pem(),
        config,
    }
}

/// Answers every request with [`BODY`]. Returns its address, and how each
/// handshake went: the client's error names no cause, its TLS alert does.
async fn serve(config: rustls::ServerConfig) -> (String, UnboundedReceiver<Result<(), String>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let acceptor = TlsAcceptor::from(Arc::new(config));
    let (handshakes, seen) = unbounded_channel();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            let handshakes = handshakes.clone();
            tokio::spawn(async move {
                let mut tls = match acceptor.accept(tcp).await {
                    Ok(tls) => tls,
                    Err(e) => return handshakes.send(Err(e.to_string())).unwrap_or_default(),
                };
                let _ = handshakes.send(Ok(()));
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    request.push(tls.read_u8().await.unwrap());
                }
                let length = BODY.len();
                let answer = format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {length}\r\nconnection: close\r\n\r\n{BODY}"
                );
                tls.write_all(answer.as_bytes()).await.unwrap();
                let _ = tls.shutdown().await;
            });
        }
    });
    (format!("https://localhost:{port}/"), seen)
}

/// The body, or how the client refused the server.
fn fetch_with_trust_in(trusted: &str, server: rustls::ServerConfig) -> Result<String, String> {
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), trusted).unwrap();
    // No other thread runs here: the runtime below is the only one.
    std::env::set_var("SSL_CERT_FILE", file.path());
    std::env::remove_var("SSL_CERT_DIR");
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let (url, mut handshakes) = serve(server).await;
            let body = atomic_lib::client::fetch_body(&url, "text/plain", None).await;
            handshakes.recv().await.unwrap()?;
            Ok(body.unwrap())
        })
}

/// One test, because both halves change the process's environment.
#[test]
fn https_works_without_a_provider_from_the_app_and_checks_the_certificate() {
    assert!(rustls::crypto::CryptoProvider::get_default().is_none());

    // Another certificate for the same name is trusted, not the server's.
    let (server, other) = (self_signed(), self_signed());
    let refused = fetch_with_trust_in(&other.pem, server.config).unwrap_err();
    assert!(refused.contains("fatal alert"), "{refused}");
    assert!(rustls::crypto::CryptoProvider::get_default().is_some());

    // Only here does the platform verifier read its roots from SSL_CERT_FILE.
    if cfg!(all(unix, not(target_vendor = "apple"))) {
        let server = self_signed();
        let body = fetch_with_trust_in(&server.pem, server.config).unwrap();
        assert_eq!(body, BODY);
    }
}
