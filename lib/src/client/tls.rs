//! The process's crypto provider, and an explicit TLS configuration for the
//! WebSocket client on Android and iOS.
//!
//! ring is the only crypto library this crate compiles for TLS. iroh uses it
//! too, and aws-lc next to it only made the binary bigger.
//!
//! On Android and iOS, `tokio_tungstenite::connect_async` cannot build a working
//! TLS config by itself: it asks `rustls-native-certs` for the trust roots, which
//! finds none there. So the config is built here from an explicit ring provider
//! and an explicit root store.

#[cfg(feature = "ws")]
use std::sync::{Arc, OnceLock};

#[cfg(feature = "ws")]
use rustls::{ClientConfig, RootCertStore};
#[cfg(feature = "ws")]
use tokio_tungstenite::Connector;

/// See [`super::install_default_crypto_provider`].
pub(crate) fn install_default_provider() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // Err means another provider is already installed: fine.
        // rustls 0.23.48 deprecates the ring provider (no post-quantum key exchange); we keep ring on purpose until we choose a replacement.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// Trust roots: the bundled Mozilla set, plus the system's CA certificates on
/// Android. The bundled set is always added, so an empty or unreadable system
/// store still yields a working client. Unparsable system certificates are
/// skipped. iOS gives apps no list of its roots, so a certificate authority
/// that someone installed on an iPhone is not trusted here.
#[cfg(feature = "ws")]
pub(crate) fn root_store() -> RootCertStore {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    #[cfg(target_os = "android")]
    for der in super::helpers::android_root_ders() {
        let _ = roots.add(rustls::pki_types::CertificateDer::from(der.clone()));
    }
    roots
}

/// A client config using the ring provider explicitly (never the process
/// default) and [`root_store`].
#[cfg(feature = "ws")]
#[allow(deprecated)] // ring provider, see install_default above
pub(crate) fn build_client_config() -> Result<ClientConfig, rustls::Error> {
    Ok(
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(root_store())
            .with_no_client_auth(),
    )
}

/// How a WebSocket connects over TLS: with our own config on a phone, and with
/// what `tokio_tungstenite` builds from the system's roots elsewhere (`None`).
#[cfg(feature = "ws")]
pub(crate) fn ws_connector() -> Option<Connector> {
    cfg!(any(target_os = "android", target_os = "ios")).then(|| Connector::Rustls(client_config()))
}

/// The shared, lazily built client config.
#[cfg(feature = "ws")]
fn client_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            Arc::new(build_client_config().expect("ring supports the default TLS versions"))
        })
        .clone()
}

#[cfg(all(test, feature = "ws"))]
mod tests {
    use super::*;

    #[test]
    fn root_store_is_not_empty() {
        assert!(!root_store().is_empty());
    }

    #[test]
    fn config_builds_without_default_provider() {
        build_client_config().expect("config builds with explicit ring provider");
    }

    /// An app can compile a second backend next to ring; then
    /// `ClientConfig::builder()` panics unless a default provider is installed.
    #[test]
    fn default_builder_works_after_install() {
        crate::client::install_default_crypto_provider();
        crate::client::install_default_crypto_provider();
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
        let _ = ClientConfig::builder()
            .with_root_certificates(root_store())
            .with_no_client_auth();
    }
}
