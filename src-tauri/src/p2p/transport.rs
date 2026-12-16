//! Authenticated, encrypted swarm transport.
//!
//! `Noise_XX_25519_ChaChaPoly_SHA256` (via `snow`): both sides prove possession of a
//! static X25519 key, and each static key is bound to the peer's Ed25519 identity by a
//! signature carried in the handshake payload. The static key is derived from the
//! identity seed with a dedicated HKDF label, so it is not the library-wrapping key.
//!
//! After the handshake, application messages are framed as `u32 length || body`, cut into
//! Noise records (`u16 length || ciphertext`). Every read and write is bounded in size
//! and time.

use crate::p2p::identity::{peer_id_from_pubkey, verify_signature, PeerIdentity};
use crate::p2p::protocol::{decode_message, encode_message, Limits, P2pMessage, ProtocolError};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::time::timeout;
use zeroize::Zeroize;

const NOISE_PARAMS: &str = "Noise_XX_25519_ChaChaPoly_SHA256";
const PROLOGUE: &[u8] = b"cloudbreak-swarm/2";
const STATIC_BINDING_LABEL: &[u8] = b"cloudbreak-swarm-static-v1|";
/// Noise limits a record to 65535 bytes; 16 are the AEAD tag.
const MAX_PLAIN_RECORD: usize = 65535 - 16;
const MAX_HANDSHAKE_RECORD: usize = 2048;

#[derive(Debug, thiserror::Error)]
pub enum TransportError {
    #[error("io: {0}")]
    Io(String),
    #[error("timed out")]
    Timeout,
    #[error("message too large ({0} bytes)")]
    TooLarge(usize),
    #[error("handshake failed: {0}")]
    Handshake(String),
    #[error("protocol: {0}")]
    Protocol(String),
}

impl From<ProtocolError> for TransportError {
    fn from(e: ProtocolError) -> Self {
        match e {
            ProtocolError::Io(s) => TransportError::Io(s),
            ProtocolError::Proto(s) => TransportError::Protocol(s),
            ProtocolError::Timeout => TransportError::Timeout,
            ProtocolError::TooLarge(n) => TransportError::TooLarge(n),
        }
    }
}

fn io_err(e: std::io::Error) -> TransportError {
    TransportError::Io(e.to_string())
}

/// Dedicated transport static key, domain-separated from the key-wrapping X25519 key.
fn transport_static_key(identity: &PeerIdentity) -> [u8; 32] {
    let mut seed = identity.x25519_secret().to_bytes();
    let hk = Hkdf::<Sha256>::new(Some(b"cloudbreak-swarm-transport-v1"), &seed);
    let mut out = [0u8; 32];
    hk.expand(b"x25519-static", &mut out).expect("HKDF expand");
    seed.zeroize();
    out
}

#[derive(Serialize, Deserialize)]
struct HandshakePayload {
    ed25519: String,
    sig: String,
}

fn local_payload(identity: &PeerIdentity, static_pub: &[u8]) -> Vec<u8> {
    let mut msg = STATIC_BINDING_LABEL.to_vec();
    msg.extend_from_slice(hex::encode(static_pub).as_bytes());
    serde_json::to_vec(&HandshakePayload {
        ed25519: identity.public_key_hex.clone(),
        sig: identity.sign(&msg),
    })
    .expect("payload serializes")
}

/// Returns (peer_id, ed25519 public key hex) if the payload binds `remote_static` to an identity.
fn verify_payload(payload: &[u8], remote_static: &[u8]) -> Result<(String, String), TransportError> {
    let p: HandshakePayload = serde_json::from_slice(payload)
        .map_err(|_| TransportError::Handshake("bad identity payload".into()))?;
    let pk = hex::decode(&p.ed25519)
        .map_err(|_| TransportError::Handshake("bad identity key".into()))?;
    let mut msg = STATIC_BINDING_LABEL.to_vec();
    msg.extend_from_slice(hex::encode(remote_static).as_bytes());
    verify_signature(&p.ed25519, &msg, &p.sig)
        .map_err(|_| TransportError::Handshake("identity signature invalid".into()))?;
    Ok((peer_id_from_pubkey(&pk), p.ed25519))
}

async fn write_record<S: AsyncWrite + Unpin>(io: &mut S, data: &[u8]) -> Result<(), TransportError> {
    let len = u16::try_from(data.len()).map_err(|_| TransportError::TooLarge(data.len()))?;
    io.write_all(&len.to_be_bytes()).await.map_err(io_err)?;
    io.write_all(data).await.map_err(io_err)?;
    Ok(())
}

async fn read_record<S: AsyncRead + Unpin>(io: &mut S, max: usize) -> Result<Vec<u8>, TransportError> {
    let mut len = [0u8; 2];
    io.read_exact(&mut len).await.map_err(io_err)?;
    let len = u16::from_be_bytes(len) as usize;
    if len > max {
        return Err(TransportError::TooLarge(len));
    }
    let mut buf = vec![0u8; len];
    io.read_exact(&mut buf).await.map_err(io_err)?;
    Ok(buf)
}

pub struct Handshaken<S> {
    pub stream: SecureStream<S>,
    pub remote_peer_id: String,
    pub remote_public_key_hex: String,
    /// Unique per session; covers both ephemeral and static keys. Membership proofs bind to it.
    pub handshake_hash: Vec<u8>,
}

/// Run the Noise XX handshake. `expected_peer_id` pins the remote identity (dialers pass the
/// seeder id from the signed invite).
pub async fn handshake<S>(
    io: S,
    identity: &PeerIdentity,
    initiator: bool,
    expected_peer_id: Option<&str>,
    limits: &Limits,
) -> Result<Handshaken<S>, TransportError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut sk = transport_static_key(identity);
    let result = handshake_with_key(io, &sk, identity, initiator, expected_peer_id, limits, None).await;
    sk.zeroize();
    result
}

async fn handshake_with_key<S>(
    mut io: S,
    static_sk: &[u8; 32],
    identity: &PeerIdentity,
    initiator: bool,
    expected_peer_id: Option<&str>,
    limits: &Limits,
    payload_override: Option<Vec<u8>>,
) -> Result<Handshaken<S>, TransportError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let run = async {
        let params = NOISE_PARAMS
            .parse()
            .map_err(|e: snow::Error| TransportError::Handshake(e.to_string()))?;
        let builder = snow::Builder::new(params)
            .local_private_key(static_sk)
            .prologue(PROLOGUE);
        let mut hs = if initiator {
            builder.build_initiator()
        } else {
            builder.build_responder()
        }
        .map_err(|e| TransportError::Handshake(e.to_string()))?;

        let hs_err = |e: snow::Error| TransportError::Handshake(e.to_string());
        let mut out = vec![0u8; MAX_HANDSHAKE_RECORD];
        let mut payload_buf = vec![0u8; MAX_HANDSHAKE_RECORD];

        // Static public key (needed for our own binding signature) from a throwaway handshake
        // would be wasteful; derive it directly instead.
        let static_pub = {
            let secret = x25519_dalek::StaticSecret::from(*static_sk);
            x25519_dalek::PublicKey::from(&secret).to_bytes()
        };
        let my_payload = payload_override.unwrap_or_else(|| local_payload(identity, &static_pub));

        let remote: (String, String);
        if initiator {
            // -> e
            let n = hs.write_message(&[], &mut out).map_err(hs_err)?;
            write_record(&mut io, &out[..n]).await?;
            // <- e, ee, s, es (+ responder identity)
            let msg = read_record(&mut io, MAX_HANDSHAKE_RECORD).await?;
            let n = hs.read_message(&msg, &mut payload_buf).map_err(hs_err)?;
            let rs = hs
                .get_remote_static()
                .ok_or_else(|| TransportError::Handshake("missing remote static".into()))?
                .to_vec();
            remote = verify_payload(&payload_buf[..n], &rs)?;
            // -> s, se (+ initiator identity)
            let n = hs.write_message(&my_payload, &mut out).map_err(hs_err)?;
            write_record(&mut io, &out[..n]).await?;
        } else {
            // <- e
            let msg = read_record(&mut io, MAX_HANDSHAKE_RECORD).await?;
            let n = hs.read_message(&msg, &mut payload_buf).map_err(hs_err)?;
            if n != 0 {
                return Err(TransportError::Handshake("unexpected payload in first message".into()));
            }
            // -> e, ee, s, es (+ responder identity)
            let n = hs.write_message(&my_payload, &mut out).map_err(hs_err)?;
            write_record(&mut io, &out[..n]).await?;
            // <- s, se (+ initiator identity)
            let msg = read_record(&mut io, MAX_HANDSHAKE_RECORD).await?;
            let n = hs.read_message(&msg, &mut payload_buf).map_err(hs_err)?;
            let rs = hs
                .get_remote_static()
                .ok_or_else(|| TransportError::Handshake("missing remote static".into()))?
                .to_vec();
            remote = verify_payload(&payload_buf[..n], &rs)?;
        }

        if !hs.is_handshake_finished() {
            return Err(TransportError::Handshake("incomplete handshake".into()));
        }
        let (remote_peer_id, remote_public_key_hex) = remote;
        if let Some(expected) = expected_peer_id {
            if expected != remote_peer_id {
                return Err(TransportError::Handshake("unexpected peer identity".into()));
            }
        }
        let handshake_hash = hs.get_handshake_hash().to_vec();
        let noise = hs.into_transport_mode().map_err(hs_err)?;
        Ok((noise, remote_peer_id, remote_public_key_hex, handshake_hash))
    };

    let (noise, remote_peer_id, remote_public_key_hex, handshake_hash) =
        match timeout(limits.handshake_timeout, run).await {
            Ok(r) => r?,
            Err(_) => return Err(TransportError::Timeout),
        };
    Ok(Handshaken {
        stream: SecureStream { io, noise },
        remote_peer_id,
        remote_public_key_hex,
        handshake_hash,
    })
}

pub struct SecureStream<S> {
    io: S,
    noise: snow::TransportState,
}

impl<S: AsyncRead + AsyncWrite + Unpin> SecureStream<S> {
    /// Send one application message. Bounded by a size-scaled deadline.
    pub async fn send_bytes(&mut self, body: &[u8], limits: &Limits) -> Result<(), TransportError> {
        let total = u32::try_from(body.len()).map_err(|_| TransportError::TooLarge(body.len()))?;
        let deadline = limits.message_deadline(body.len());
        let fut = async {
            let mut plain = Vec::with_capacity(4 + body.len().min(MAX_PLAIN_RECORD));
            plain.extend_from_slice(&total.to_be_bytes());
            let mut rest = body;
            let mut cipher = vec![0u8; 65535];
            loop {
                let room = MAX_PLAIN_RECORD - plain.len();
                let take = room.min(rest.len());
                plain.extend_from_slice(&rest[..take]);
                rest = &rest[take..];
                let n = self
                    .noise
                    .write_message(&plain, &mut cipher)
                    .map_err(|e| TransportError::Protocol(e.to_string()))?;
                write_record(&mut self.io, &cipher[..n]).await?;
                plain.clear();
                if rest.is_empty() {
                    break;
                }
            }
            self.io.flush().await.map_err(io_err)?;
            Ok(())
        };
        match timeout(deadline, fut).await {
            Ok(r) => r,
            Err(_) => Err(TransportError::Timeout),
        }
    }

    pub async fn send(&mut self, msg: &P2pMessage, limits: &Limits) -> Result<(), TransportError> {
        let bytes = encode_message(msg)?;
        self.send_bytes(&bytes, limits).await
    }

    async fn read_plain_record(&mut self, wait: Duration) -> Result<Vec<u8>, TransportError> {
        let cipher = match timeout(wait, read_record(&mut self.io, 65535)).await {
            Ok(r) => r?,
            Err(_) => return Err(TransportError::Timeout),
        };
        let mut plain = vec![0u8; cipher.len()];
        let n = self
            .noise
            .read_message(&cipher, &mut plain)
            .map_err(|e| TransportError::Protocol(format!("decrypt: {e}")))?;
        plain.truncate(n);
        Ok(plain)
    }

    /// Receive one application message of at most `max_len` bytes. `first_wait` bounds the
    /// idle time before the message starts; once it starts, the declared length is checked
    /// against `max_len` before any buffering and the rest must arrive before a deadline.
    pub async fn recv_bytes(
        &mut self,
        max_len: usize,
        first_wait: Duration,
        limits: &Limits,
    ) -> Result<Vec<u8>, TransportError> {
        let first = self.read_plain_record(first_wait).await?;
        if first.len() < 4 {
            return Err(TransportError::Protocol("short frame header".into()));
        }
        let declared = u32::from_be_bytes([first[0], first[1], first[2], first[3]]) as usize;
        if declared > max_len {
            return Err(TransportError::TooLarge(declared));
        }
        let mut body = Vec::with_capacity(declared.min(MAX_PLAIN_RECORD));
        body.extend_from_slice(&first[4..]);
        let started = Instant::now();
        let deadline = limits.message_deadline(declared);
        while body.len() < declared {
            let remaining = deadline
                .checked_sub(started.elapsed())
                .ok_or(TransportError::Timeout)?;
            let rec = self
                .read_plain_record(limits.record_timeout.min(remaining))
                .await?;
            if rec.is_empty() {
                return Err(TransportError::Protocol("empty record".into()));
            }
            body.extend_from_slice(&rec);
        }
        if body.len() != declared {
            return Err(TransportError::Protocol("trailing bytes after message".into()));
        }
        Ok(body)
    }

    pub async fn recv(
        &mut self,
        max_len: usize,
        first_wait: Duration,
        limits: &Limits,
    ) -> Result<P2pMessage, TransportError> {
        let bytes = self.recv_bytes(max_len, first_wait, limits).await?;
        Ok(decode_message(&bytes, max_len)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::p2p::protocol::{ControlMessage, MAX_CONTROL_MESSAGE};
    use tokio::io::duplex;

    fn fast_limits() -> Limits {
        Limits {
            handshake_timeout: Duration::from_millis(400),
            record_timeout: Duration::from_millis(200),
            message_base_timeout: Duration::from_millis(500),
            ..Limits::default()
        }
    }

    async fn pair(
        a: &PeerIdentity,
        b: &PeerIdentity,
        pin: Option<&str>,
    ) -> (
        Result<Handshaken<tokio::io::DuplexStream>, TransportError>,
        Result<Handshaken<tokio::io::DuplexStream>, TransportError>,
    ) {
        let (x, y) = duplex(1 << 20);
        let l = Limits::default();
        tokio::join!(
            handshake(x, a, true, pin, &l),
            handshake(y, b, false, None, &l)
        )
    }

    #[tokio::test]
    async fn handshake_authenticates_both_peers_and_roundtrips() {
        let a = PeerIdentity::generate("a");
        let b = PeerIdentity::generate("b");
        let (ra, rb) = pair(&a, &b, Some(&b.peer_id)).await;
        let (mut ha, mut hb) = (ra.unwrap(), rb.unwrap());
        assert_eq!(ha.remote_peer_id, b.peer_id);
        assert_eq!(hb.remote_peer_id, a.peer_id);
        assert_eq!(ha.handshake_hash, hb.handshake_hash);

        let l = Limits::default();
        // Larger than one Noise record: exercises segmentation.
        let big = P2pMessage::Block {
            cid: "ab".repeat(32),
            data: (0..300_000u32).map(|i| (i % 251) as u8).collect(),
        };
        let send = ha.stream.send(&big, &l);
        let recv = hb.stream.recv(1 << 20, Duration::from_secs(5), &l);
        let (s, r) = tokio::join!(send, recv);
        s.unwrap();
        assert_eq!(r.unwrap(), big);
    }

    #[tokio::test]
    async fn handshake_rejects_pinned_identity_mismatch() {
        let a = PeerIdentity::generate("a");
        let b = PeerIdentity::generate("b");
        let stranger = PeerIdentity::generate("c");
        let (ra, _rb) = pair(&a, &b, Some(&stranger.peer_id)).await;
        assert!(matches!(ra, Err(TransportError::Handshake(_))));
    }

    #[tokio::test]
    async fn handshake_rejects_identity_not_bound_to_static_key() {
        // The responder speaks valid Noise but presents an Ed25519 identity signature made
        // for a different static key (e.g. a replayed payload).
        let a = PeerIdentity::generate("a");
        let b = PeerIdentity::generate("b");
        let victim = PeerIdentity::generate("victim");
        let forged = local_payload(&victim, &[9u8; 32]);
        let (x, y) = duplex(1 << 20);
        let l = Limits::default();
        let sk = transport_static_key(&b);
        let (ra, rb) = tokio::join!(
            handshake(x, &a, true, None, &l),
            handshake_with_key(y, &sk, &b, false, None, &l, Some(forged))
        );
        assert!(matches!(ra, Err(TransportError::Handshake(_))));
        assert!(rb.is_err());
    }

    #[tokio::test]
    async fn handshake_rejects_garbage_and_plaintext_clients() {
        let b = PeerIdentity::generate("b");
        // Old plaintext v1 client: sends a length-prefixed JSON Identify.
        let (mut client, server) = duplex(1 << 16);
        let l = Limits::default();
        let srv = tokio::spawn(async move { handshake(server, &b, false, None, &l).await.map(|_| ()) });
        let json = br#"{"type":"identify","peerId":"x"}"#;
        client.write_all(&(json.len() as u32).to_be_bytes()).await.unwrap();
        client.write_all(json).await.unwrap();
        client.flush().await.unwrap();
        let res = srv.await.unwrap();
        assert!(res.is_err());
    }

    #[tokio::test]
    async fn handshake_times_out_on_silent_peer() {
        let b = PeerIdentity::generate("b");
        let (_client, server) = duplex(1024);
        let l = fast_limits();
        let started = Instant::now();
        let res = handshake(server, &b, false, None, &l).await;
        assert!(matches!(res, Err(TransportError::Timeout)));
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[tokio::test]
    async fn oversized_message_rejected_before_buffering() {
        let a = PeerIdentity::generate("a");
        let b = PeerIdentity::generate("b");
        let (ra, rb) = pair(&a, &b, None).await;
        let (mut ha, mut hb) = (ra.unwrap(), rb.unwrap());
        let l = Limits::default();
        let body = vec![0u8; MAX_CONTROL_MESSAGE + 1];
        // Sender is allowed to try; receiver must refuse as soon as it sees the header.
        let send = ha.stream.send_bytes(&body, &l);
        let recv = hb
            .stream
            .recv_bytes(MAX_CONTROL_MESSAGE, Duration::from_secs(5), &l);
        let (_s, r) = tokio::join!(send, recv);
        assert!(matches!(r, Err(TransportError::TooLarge(n)) if n == MAX_CONTROL_MESSAGE + 1));
    }

    #[tokio::test]
    async fn stalled_message_times_out() {
        let a = PeerIdentity::generate("a");
        let b = PeerIdentity::generate("b");
        let (ra, rb) = pair(&a, &b, None).await;
        let (mut ha, mut hb) = (ra.unwrap(), rb.unwrap());
        let l = fast_limits();

        // Sender writes only the first record of a two-record message, then stalls.
        let declared: u32 = 100_000;
        let mut plain = declared.to_be_bytes().to_vec();
        plain.extend_from_slice(&vec![1u8; MAX_PLAIN_RECORD - 4]);
        let mut cipher = vec![0u8; 65535];
        let n = ha.stream.noise.write_message(&plain, &mut cipher).unwrap();
        write_record(&mut ha.stream.io, &cipher[..n]).await.unwrap();

        let started = Instant::now();
        let r = hb.stream.recv_bytes(1 << 20, Duration::from_secs(5), &l).await;
        assert!(matches!(r, Err(TransportError::Timeout)));
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[tokio::test]
    async fn idle_wait_times_out() {
        let a = PeerIdentity::generate("a");
        let b = PeerIdentity::generate("b");
        let (ra, rb) = pair(&a, &b, None).await;
        let (_ha, mut hb) = (ra.unwrap(), rb.unwrap());
        let l = fast_limits();
        let r = hb
            .stream
            .recv(MAX_CONTROL_MESSAGE, Duration::from_millis(150), &l)
            .await;
        assert!(matches!(r, Err(TransportError::Timeout)));
    }

    #[tokio::test]
    async fn tampered_ciphertext_is_rejected() {
        let a = PeerIdentity::generate("a");
        let b = PeerIdentity::generate("b");
        let (ra, rb) = pair(&a, &b, None).await;
        let (mut ha, mut hb) = (ra.unwrap(), rb.unwrap());
        let msg = encode_message(&P2pMessage::Control(ControlMessage::Error {
            message: "hi".into(),
        }))
        .unwrap();
        let mut plain = (msg.len() as u32).to_be_bytes().to_vec();
        plain.extend_from_slice(&msg);
        let mut cipher = vec![0u8; 65535];
        let n = ha.stream.noise.write_message(&plain, &mut cipher).unwrap();
        cipher[n / 2] ^= 0x01;
        write_record(&mut ha.stream.io, &cipher[..n]).await.unwrap();
        let r = hb
            .stream
            .recv(MAX_CONTROL_MESSAGE, Duration::from_secs(5), &Limits::default())
            .await;
        assert!(matches!(r, Err(TransportError::Protocol(_))));
    }
}
