//! Library membership proofs for the swarm.
//!
//! A peer is a *member* of a library when it holds the library root key (the key an
//! invite wraps). The root key itself never crosses the wire: both sides derive a
//! separate auth key from it and prove possession with an HMAC bound to the Noise
//! handshake hash (which covers both ephemeral and static keys), so a proof cannot be
//! replayed on another session or by another peer.

use crate::p2p::keys::LibraryRootKey;
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use zeroize::Zeroize;

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ProofRole {
    Initiator,
    Responder,
}

impl ProofRole {
    fn label(self) -> &'static [u8] {
        match self {
            ProofRole::Initiator => b"initiator",
            ProofRole::Responder => b"responder",
        }
    }
}

#[derive(Clone)]
pub struct LibraryAuthKey([u8; 32]);

impl LibraryAuthKey {
    pub fn derive(root_key: &LibraryRootKey, root_cid: &str) -> Self {
        let hk = Hkdf::<Sha256>::new(Some(b"cloudbreak-swarm-auth-v1"), &root_key.0);
        let mut out = [0u8; 32];
        hk.expand(root_cid.as_bytes(), &mut out).expect("HKDF expand");
        Self(out)
    }

    fn mac(&self, role: ProofRole, handshake_hash: &[u8], root_cid: &str) -> HmacSha256 {
        let mut mac = <HmacSha256 as KeyInit>::new_from_slice(&self.0).expect("HMAC key");
        mac.update(b"cloudbreak-swarm-proof-v1|");
        mac.update(role.label());
        mac.update(b"|");
        mac.update(handshake_hash);
        mac.update(b"|");
        mac.update(root_cid.as_bytes());
        mac
    }

    pub fn prove(&self, role: ProofRole, handshake_hash: &[u8], root_cid: &str) -> String {
        hex::encode(self.mac(role, handshake_hash, root_cid).finalize().into_bytes())
    }

    pub fn verify(&self, role: ProofRole, handshake_hash: &[u8], root_cid: &str, proof_hex: &str) -> bool {
        let Ok(bytes) = hex::decode(proof_hex) else {
            return false;
        };
        self.mac(role, handshake_hash, root_cid).verify_slice(&bytes).is_ok()
    }
}

impl Drop for LibraryAuthKey {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proof_roundtrip_and_binding() {
        let root = LibraryRootKey::random();
        let other = LibraryRootKey::random();
        let k = LibraryAuthKey::derive(&root, "cid1");
        let hash = [7u8; 32];
        let p = k.prove(ProofRole::Initiator, &hash, "cid1");
        assert!(k.verify(ProofRole::Initiator, &hash, "cid1", &p));
        assert!(!k.verify(ProofRole::Responder, &hash, "cid1", &p));
        assert!(!k.verify(ProofRole::Initiator, &[8u8; 32], "cid1", &p));
        assert!(!k.verify(ProofRole::Initiator, &hash, "cid2", &p));
        assert!(!k.verify(ProofRole::Initiator, &hash, "cid1", "zz"));
        let wrong = LibraryAuthKey::derive(&other, "cid1");
        assert!(!wrong.verify(ProofRole::Initiator, &hash, "cid1", &p));
    }
}
