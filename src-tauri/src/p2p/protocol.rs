//! Swarm application messages and wire limits (protocol v2).
//!
//! Messages travel inside the encrypted, authenticated Noise channel from
//! `transport.rs`. Control messages are JSON; `Block` carries raw ciphertext
//! bytes (no hex) so a 1 MiB chunk costs 1 MiB on the wire.

use serde::{Deserialize, Serialize};
use std::time::Duration;

/// v2 = Noise XX transport + per-library membership proof. v1 (plaintext TCP) is not spoken.
pub const PROTOCOL_VERSION: u32 = 2;
pub const DEFAULT_PORT: u16 = 7421;

/// Max encoded size of any control message (Auth, Want, Missing, Error ...).
pub const MAX_CONTROL_MESSAGE: usize = 64 * 1024;
/// Max raw chunk size we accept from a seeder. Manifests are stored as one chunk and
/// grow with library size, so this is larger than `CHUNK_SIZE` (matches the 32 MB IPC cap).
pub const MAX_BLOCK_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_CIDS_PER_WANT: usize = 64;
pub const MAX_LIBRARIES_PER_CONNECTION: usize = 8;

/// Timeouts, connection caps and rate limits. Tests shrink these; production uses `Default`.
#[derive(Debug, Clone)]
pub struct Limits {
    pub connect_timeout: Duration,
    pub handshake_timeout: Duration,
    /// After the handshake the peer must prove library membership within this time.
    pub auth_timeout: Duration,
    /// Max wait for the next request on an authenticated, otherwise quiet session.
    pub session_idle_timeout: Duration,
    /// Max wait between two records of one message (slow-loris guard).
    pub record_timeout: Duration,
    /// A message may take `message_base_timeout + len / min_throughput_bytes_per_sec` in total.
    pub message_base_timeout: Duration,
    pub min_throughput_bytes_per_sec: usize,
    pub max_inbound: usize,
    pub max_inbound_per_ip: usize,
    /// Token bucket for `Want` messages on one connection.
    pub want_burst: f64,
    pub want_refill_per_sec: f64,
    /// Bad requests (unauthorized root, malformed cid) tolerated before the connection is dropped.
    pub max_violations: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(8),
            handshake_timeout: Duration::from_secs(10),
            auth_timeout: Duration::from_secs(10),
            session_idle_timeout: Duration::from_secs(300),
            record_timeout: Duration::from_secs(15),
            message_base_timeout: Duration::from_secs(15),
            min_throughput_bytes_per_sec: 32 * 1024,
            max_inbound: 32,
            max_inbound_per_ip: 4,
            want_burst: 32.0,
            want_refill_per_sec: 16.0,
            max_violations: 3,
        }
    }
}

impl Limits {
    pub fn message_deadline(&self, len: usize) -> Duration {
        self.message_base_timeout
            + Duration::from_secs((len / self.min_throughput_bytes_per_sec.max(1)) as u64)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ControlMessage {
    /// Initiator: prove knowledge of the library key for `root_cid`.
    Auth { root_cid: String, proof_hex: String },
    /// Responder: counter-proof so the initiator knows it reached a member.
    AuthOk { root_cid: String, proof_hex: String },
    Want { root_cid: String, cids: Vec<String> },
    /// Requested CIDs the responder does not hold.
    Missing { root_cid: String, cids: Vec<String> },
    Error { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum P2pMessage {
    Control(ControlMessage),
    Block { cid: String, data: Vec<u8> },
}

#[derive(Debug, thiserror::Error)]
pub enum ProtocolError {
    #[error("io: {0}")]
    Io(String),
    #[error("protocol: {0}")]
    Proto(String),
    #[error("timed out")]
    Timeout,
    #[error("message too large ({0} bytes)")]
    TooLarge(usize),
}

const TAG_CONTROL: u8 = 1;
const TAG_BLOCK: u8 = 2;

pub fn is_valid_cid(cid: &str) -> bool {
    cid.len() == 64 && cid.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn encode_message(msg: &P2pMessage) -> Result<Vec<u8>, ProtocolError> {
    match msg {
        P2pMessage::Control(c) => {
            let mut out = vec![TAG_CONTROL];
            serde_json::to_writer(&mut out, c).map_err(|e| ProtocolError::Proto(e.to_string()))?;
            if out.len() > MAX_CONTROL_MESSAGE {
                return Err(ProtocolError::TooLarge(out.len()));
            }
            Ok(out)
        }
        P2pMessage::Block { cid, data } => {
            let raw = hex::decode(cid).map_err(|_| ProtocolError::Proto("bad cid".into()))?;
            if raw.len() != 32 {
                return Err(ProtocolError::Proto("bad cid".into()));
            }
            if data.len() > MAX_BLOCK_BYTES {
                return Err(ProtocolError::TooLarge(data.len()));
            }
            let mut out = Vec::with_capacity(33 + data.len());
            out.push(TAG_BLOCK);
            out.extend_from_slice(&raw);
            out.extend_from_slice(data);
            Ok(out)
        }
    }
}

/// `max_len` is the receiver's role-specific cap on the whole encoded message.
pub fn decode_message(bytes: &[u8], max_len: usize) -> Result<P2pMessage, ProtocolError> {
    if bytes.len() > max_len {
        return Err(ProtocolError::TooLarge(bytes.len()));
    }
    let (&tag, rest) = bytes
        .split_first()
        .ok_or_else(|| ProtocolError::Proto("empty message".into()))?;
    match tag {
        TAG_CONTROL => {
            if bytes.len() > MAX_CONTROL_MESSAGE {
                return Err(ProtocolError::TooLarge(bytes.len()));
            }
            let c: ControlMessage =
                serde_json::from_slice(rest).map_err(|e| ProtocolError::Proto(e.to_string()))?;
            Ok(P2pMessage::Control(c))
        }
        TAG_BLOCK => {
            if rest.len() < 32 {
                return Err(ProtocolError::Proto("short block".into()));
            }
            let (cid, data) = rest.split_at(32);
            Ok(P2pMessage::Block {
                cid: hex::encode(cid),
                data: data.to_vec(),
            })
        }
        other => Err(ProtocolError::Proto(format!("unknown message tag {other}"))),
    }
}

pub fn multiaddr_tcp(host: &str, port: u16) -> String {
    format!("/ip4/{host}/tcp/{port}")
}

pub fn parse_tcp_multiaddr(addr: &str) -> Option<(String, u16)> {
    // /ip4/127.0.0.1/tcp/7421
    let parts: Vec<&str> = addr.trim().split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() >= 4 && parts[0] == "ip4" && parts[2] == "tcp" {
        let host = parts[1].to_string();
        let port = parts[3].parse().ok()?;
        return Some((host, port));
    }
    // host:port fallback
    if let Some((h, p)) = addr.rsplit_once(':') {
        if let Ok(port) = p.parse() {
            return Some((h.to_string(), port));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_roundtrip() {
        let m = P2pMessage::Control(ControlMessage::Want {
            root_cid: "a".repeat(64),
            cids: vec!["b".repeat(64)],
        });
        let enc = encode_message(&m).unwrap();
        assert_eq!(decode_message(&enc, MAX_CONTROL_MESSAGE).unwrap(), m);
    }

    #[test]
    fn block_roundtrip_is_binary() {
        let cid = "ab".repeat(32);
        let m = P2pMessage::Block {
            cid: cid.clone(),
            data: vec![7u8; 1000],
        };
        let enc = encode_message(&m).unwrap();
        assert_eq!(enc.len(), 1 + 32 + 1000);
        assert_eq!(decode_message(&enc, MAX_BLOCK_BYTES).unwrap(), m);
    }

    #[test]
    fn oversized_and_malformed_rejected() {
        let enc = encode_message(&P2pMessage::Block {
            cid: "ab".repeat(32),
            data: vec![0u8; 5000],
        })
        .unwrap();
        assert!(matches!(
            decode_message(&enc, MAX_CONTROL_MESSAGE.min(1024)),
            Err(ProtocolError::TooLarge(_))
        ));
        assert!(decode_message(&[], 100).is_err());
        assert!(decode_message(&[9, 1, 2], 100).is_err());
        assert!(decode_message(&[TAG_BLOCK, 1, 2], 100).is_err());
        assert!(decode_message(&[TAG_CONTROL, b'{'], 100).is_err());
    }

    #[test]
    fn cid_validation() {
        assert!(is_valid_cid(&"0f".repeat(32)));
        assert!(!is_valid_cid("../../etc/passwd"));
        assert!(!is_valid_cid(&"0F".repeat(32)));
        assert!(!is_valid_cid(&"0f".repeat(31)));
    }

    #[test]
    fn multiaddr_parse() {
        assert_eq!(
            parse_tcp_multiaddr("/ip4/127.0.0.1/tcp/7421"),
            Some(("127.0.0.1".into(), 7421))
        );
        assert_eq!(parse_tcp_multiaddr("10.0.0.2:99"), Some(("10.0.0.2".into(), 99)));
    }
}
