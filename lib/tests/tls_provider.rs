//! A crypto provider that the app installed stays in place. In a file of its
//! own because there is one per process.
#![cfg(not(target_arch = "wasm32"))]

use tokio_rustls::rustls::crypto::{ring, CryptoProvider};

#[test]
fn the_provider_of_the_app_stays() {
    #[allow(deprecated)] // ring on purpose, see `client::tls`
    let mut of_the_app = ring::default_provider();
    of_the_app.cipher_suites.truncate(1);
    of_the_app.install_default().unwrap();

    atomic_lib::client::install_default_crypto_provider();

    let installed = CryptoProvider::get_default().unwrap();
    assert_eq!(installed.cipher_suites.len(), 1);
}
