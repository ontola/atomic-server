/*!
# Client

Functions for fetching data from an instance of AtomicServer.

*/

pub mod helpers;
pub use helpers::*;
pub mod connected;
pub mod search;
#[cfg(not(target_arch = "wasm32"))]
pub(crate) mod tls;
#[cfg(feature = "ws")]
pub mod ws;

/// Installs the ring rustls `CryptoProvider` as the process default, once.
///
/// Our reqwest has no crypto of its own (`rustls-no-provider`): building a
/// client panics ("No provider set") when no default is installed, also for
/// plain HTTP. Every client in this crate calls this first. An app that builds
/// its own reqwest or rustls client can call it at startup.
///
/// Works with every feature set. Safe to call from anywhere, any number of
/// times; a provider installed earlier by someone else is left in place. On
/// wasm32 it does nothing, the browser does TLS there.
pub fn install_default_crypto_provider() {
    #[cfg(not(target_arch = "wasm32"))]
    tls::install_default_provider();
}
