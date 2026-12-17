//! TLS connector for `wss://` gateways.
//!
//! `tokio-tungstenite` is built with `rustls` but without a bundled crypto provider, so we pick
//! `ring` explicitly instead of relying on a process-default that is never installed. Gateways
//! that sit behind a self-signed certificate can opt out of verification with
//! `--insecure-skip-tls-verify`; the transport stays encrypted but the peer is not authenticated.

use anyhow::{Context, Result};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{ring, CryptoProvider, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use std::sync::Arc;
use tokio_tungstenite::Connector;

#[derive(Debug)]
struct AcceptAnyServerCert {
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for AcceptAnyServerCert {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

pub fn build_client_config(insecure_skip_verify: bool) -> Result<ClientConfig> {
    // `ring` is deprecated upstream only for lacking post-quantum KX; aws-lc-rs would add a C
    // toolchain requirement to the pure-Rust agent build.
    #[allow(deprecated)]
    let provider: Arc<CryptoProvider> = Arc::new(ring::default_provider());
    let builder = ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .context("rustls rejected the default TLS protocol versions")?;
    if insecure_skip_verify {
        let verifier = AcceptAnyServerCert {
            algorithms: provider.signature_verification_algorithms,
        };
        return Ok(builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(verifier))
            .with_no_client_auth());
    }
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    Ok(builder.with_root_certificates(roots).with_no_client_auth())
}

pub fn build_connector(insecure_skip_verify: bool) -> Result<Connector> {
    Ok(Connector::Rustls(Arc::new(build_client_config(
        insecure_skip_verify,
    )?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_verifying_and_insecure_configs_without_a_process_default_provider() {
        assert!(build_client_config(false).is_ok());
        assert!(build_client_config(true).is_ok());
    }
}
