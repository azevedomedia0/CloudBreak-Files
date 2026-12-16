//! TCP swarm in **private mode**: listen + invite-dial only.
//! No DHT, no STUN, no peer-address gossip. Fetch uses only multiaddrs that arrived
//! inside a signed invite for that library root.
//!
//! Security model (protocol v2):
//! - Every connection runs a Noise XX handshake (`transport.rs`): encrypted, and both peers
//!   prove their Ed25519 identity.
//! - A peer may only touch a library after proving it holds that library's root key
//!   (`auth.rs`). Chunk requests for any other library are refused and drop the connection.
//! - Everything is bounded: connection counts, handshake/idle/message timeouts, message sizes
//!   and request rate (`protocol::Limits`).
//! - The listener is loopback-only unless the user opts in (`swarm_config.rs`).

use crate::p2p::auth::{LibraryAuthKey, ProofRole};
use crate::p2p::chunk_store::{cid_of_ciphertext, is_safe_library_id, library_dir, ChunkStore};
use crate::p2p::identity::PeerIdentity;
use crate::p2p::keys::{unwrap_for_peer, LibraryRootKey};
use crate::p2p::library_store::LibraryIndex;
use crate::p2p::protocol::{
    is_valid_cid, multiaddr_tcp, parse_tcp_multiaddr, ControlMessage, Limits, P2pMessage,
    MAX_BLOCK_BYTES, MAX_CIDS_PER_WANT, MAX_CONTROL_MESSAGE, MAX_LIBRARIES_PER_CONNECTION,
};
use crate::p2p::swarm_config::{detect_lan_ip, ListenMode, SwarmConfig};
use crate::p2p::transport::{handshake, Handshaken, SecureStream};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::timeout;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmPeerStatus {
    pub peer_id: String,
    /// Connection endpoint used for this session only (never used for discovery).
    pub addrs: Vec<String>,
    pub connected: bool,
    pub transfer_bytes: u64,
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmStatus {
    pub listening: bool,
    pub listen_addrs: Vec<String>,
    pub peer_id: String,
    /// Only peers that completed the handshake and proved library membership.
    pub peers: Vec<SwarmPeerStatus>,
    pub seeding_root_cids: Vec<String>,
    pub bytes_sent: u64,
    pub bytes_received: u64,
    /// Always true: no DHT / STUN / announce gossip.
    pub private_mode: bool,
    /// "loopback" (default), "lan" or "address": how far the listener is exposed.
    pub exposure: String,
}

struct KnownLibrary {
    library_id: String,
    auth_key: LibraryAuthKey,
    /// Dialers pin the seeder identity from the signed invite.
    expected_peer_id: Option<String>,
}

struct SwarmInner {
    identity: PeerIdentity,
    app_data: PathBuf,
    listen_addrs: Vec<String>,
    exposure: &'static str,
    listening: bool,
    limits: Limits,
    /// root_cid -> key material for libraries this node can authenticate for.
    libraries: HashMap<String, KnownLibrary>,
    /// root_cids we serve to authenticated members.
    seeding: HashSet<String>,
    peers: HashMap<String, SwarmPeerStatus>,
    /// Open authenticated connections per peer id (so one closing does not hide another).
    peer_conns: HashMap<String, u32>,
    /// root_cid -> multiaddrs from the invite only (private-mode dial allowlist)
    invite_dial_addrs: HashMap<String, Vec<String>>,
    bytes_sent: u64,
    bytes_received: u64,
}

pub struct SwarmHandle {
    inner: Arc<RwLock<SwarmInner>>,
    cmd_tx: mpsc::UnboundedSender<SwarmCmd>,
    local_port: u16,
    tasks: Vec<JoinHandle<()>>,
}

impl Drop for SwarmHandle {
    fn drop(&mut self) {
        for t in &self.tasks {
            t.abort();
        }
    }
}

enum SwarmCmd {
    DialInvite { root_cid: String, addrs: Vec<String> },
    /// Seed a library whose key is not registered yet: load it from the library index.
    SeedFromIndex { root_cid: String, library_id: String },
}

struct ConnTracker {
    per_ip: Mutex<HashMap<IpAddr, usize>>,
}

struct ConnGuard {
    tracker: Arc<ConnTracker>,
    ip: IpAddr,
    _permit: OwnedSemaphorePermit,
}

impl ConnGuard {
    fn try_new(
        tracker: &Arc<ConnTracker>,
        sem: &Arc<Semaphore>,
        ip: IpAddr,
        max_per_ip: usize,
    ) -> Option<Self> {
        let permit = sem.clone().try_acquire_owned().ok()?;
        let mut map = tracker.per_ip.lock();
        let n = map.entry(ip).or_insert(0);
        if *n >= max_per_ip {
            return None;
        }
        *n += 1;
        Some(Self {
            tracker: tracker.clone(),
            ip,
            _permit: permit,
        })
    }
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        let mut map = self.tracker.per_ip.lock();
        if let Some(n) = map.get_mut(&self.ip) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                map.remove(&self.ip);
            }
        }
    }
}

/// Reservation-style token bucket: callers wait for the returned duration.
struct TokenBucket {
    tokens: f64,
    cap: f64,
    refill_per_sec: f64,
    last: Instant,
}

impl TokenBucket {
    fn new(cap: f64, refill_per_sec: f64, now: Instant) -> Self {
        Self {
            tokens: cap,
            cap,
            refill_per_sec,
            last: now,
        }
    }

    fn take(&mut self, now: Instant) -> Duration {
        let dt = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + dt * self.refill_per_sec).min(self.cap);
        self.tokens -= 1.0;
        if self.tokens >= 0.0 {
            Duration::ZERO
        } else {
            Duration::from_secs_f64(-self.tokens / self.refill_per_sec.max(0.001))
        }
    }
}

impl SwarmHandle {
    /// Start with settings from `p2p_swarm.json` / environment (default: loopback only).
    /// `port` overrides the configured port.
    pub async fn start(
        identity: PeerIdentity,
        app_data: PathBuf,
        port: Option<u16>,
    ) -> Result<Self, String> {
        let mut config = SwarmConfig::load(&app_data);
        if let Some(p) = port {
            config.port = p;
        }
        Self::start_with(identity, app_data, config).await
    }

    pub async fn start_with(
        identity: PeerIdentity,
        app_data: PathBuf,
        config: SwarmConfig,
    ) -> Result<Self, String> {
        let bind = SocketAddr::new(config.listen.bind_ip(), config.port);
        let listener = TcpListener::bind(bind)
            .await
            .map_err(|e| format!("listen failed on {bind}: {e}"))?;
        let local = listener.local_addr().map_err(|e| e.to_string())?;

        let mut hosts: Vec<String> = match &config.listen {
            ListenMode::Loopback => vec!["127.0.0.1".into()],
            ListenMode::Addr(ip) => vec![ip.to_string()],
            ListenMode::Lan => {
                let mut v = vec!["127.0.0.1".to_string()];
                if let Some(ip) = detect_lan_ip() {
                    v.push(ip.to_string());
                }
                v
            }
        };
        for extra in &config.advertise {
            if !hosts.contains(extra) {
                hosts.push(extra.clone());
            }
        }
        let listen_addrs: Vec<String> = hosts.iter().map(|h| multiaddr_tcp(h, local.port())).collect();

        let limits = config.limits.clone();
        let inner = Arc::new(RwLock::new(SwarmInner {
            identity,
            app_data,
            listen_addrs,
            exposure: config.listen.label(),
            listening: true,
            limits: limits.clone(),
            libraries: HashMap::new(),
            seeding: HashSet::new(),
            peers: HashMap::new(),
            peer_conns: HashMap::new(),
            invite_dial_addrs: HashMap::new(),
            bytes_sent: 0,
            bytes_received: 0,
        }));

        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();

        let accept_inner = inner.clone();
        let sem = Arc::new(Semaphore::new(limits.max_inbound));
        let tracker = Arc::new(ConnTracker {
            per_ip: Mutex::new(HashMap::new()),
        });
        let accept = tokio::spawn(async move {
            loop {
                let Ok((stream, addr)) = listener.accept().await else {
                    break;
                };
                let max_per_ip = accept_inner.read().limits.max_inbound_per_ip;
                // Over the cap: drop immediately, before spending any CPU on a handshake.
                let Some(guard) = ConnGuard::try_new(&tracker, &sem, addr.ip(), max_per_ip) else {
                    continue;
                };
                let _ = stream.set_nodelay(true);
                let inner = accept_inner.clone();
                tokio::spawn(async move {
                    let _guard = guard;
                    let _ = serve_inbound(inner, stream, addr).await;
                });
            }
        });

        let cmd_inner = inner.clone();
        let commands = tokio::spawn(async move {
            while let Some(cmd) = cmd_rx.recv().await {
                match cmd {
                    SwarmCmd::DialInvite { root_cid, addrs } => {
                        for addr in addrs {
                            let inner = cmd_inner.clone();
                            let root = root_cid.clone();
                            tokio::spawn(async move {
                                let _ = dial_session(inner, root, addr).await;
                            });
                        }
                    }
                    SwarmCmd::SeedFromIndex { root_cid, library_id } => {
                        if let Err(e) = seed_from_index(&cmd_inner, &root_cid, &library_id) {
                            eprintln!("p2p: not seeding {library_id}: {e}");
                        }
                    }
                }
            }
        });

        Ok(SwarmHandle {
            inner,
            cmd_tx,
            local_port: local.port(),
            tasks: vec![accept, commands],
        })
    }

    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    pub fn status(&self) -> SwarmStatus {
        let r = self.inner.read();
        SwarmStatus {
            listening: r.listening,
            listen_addrs: r.listen_addrs.clone(),
            peer_id: r.identity.peer_id.clone(),
            peers: r.peers.values().cloned().collect(),
            seeding_root_cids: r.seeding.iter().cloned().collect(),
            bytes_sent: r.bytes_sent,
            bytes_received: r.bytes_received,
            private_mode: true,
            exposure: r.exposure.to_string(),
        }
    }

    pub fn listen_addrs(&self) -> Vec<String> {
        self.inner.read().listen_addrs.clone()
    }

    /// Make this node able to authenticate for a library (as seeder or as invitee) without
    /// ever sending the root key. `expected_peer_id` pins the seeder from the invite.
    pub fn register_library(
        &self,
        root_cid: &str,
        library_id: &str,
        root_key: &LibraryRootKey,
        expected_peer_id: Option<String>,
    ) -> Result<(), String> {
        if !is_safe_library_id(library_id) {
            return Err("unsafe library id".into());
        }
        if !is_valid_cid(root_cid) {
            return Err("invalid root cid".into());
        }
        self.inner.write().libraries.insert(
            root_cid.to_string(),
            KnownLibrary {
                library_id: library_id.to_string(),
                auth_key: LibraryAuthKey::derive(root_key, root_cid),
                expected_peer_id,
            },
        );
        Ok(())
    }

    /// Private mode: register invite multiaddrs and dial only those (needs `register_library`).
    pub fn dial_invite(&self, root_cid: String, addrs: Vec<String>) {
        {
            let mut w = self.inner.write();
            let entry = w.invite_dial_addrs.entry(root_cid.clone()).or_default();
            for a in &addrs {
                if !entry.contains(a) {
                    entry.push(a.clone());
                }
            }
        }
        let _ = self.cmd_tx.send(SwarmCmd::DialInvite { root_cid, addrs });
    }

    /// Serve this library to authenticated members.
    pub fn seed_library(&self, root_cid: String, library_id: String) {
        {
            let mut w = self.inner.write();
            if let Some(lib) = w.libraries.get(&root_cid) {
                if lib.library_id == library_id {
                    w.seeding.insert(root_cid);
                    return;
                }
            }
        }
        let _ = self.cmd_tx.send(SwarmCmd::SeedFromIndex { root_cid, library_id });
    }

    pub async fn fetch_missing(
        &self,
        root_cid: String,
        want_cids: Vec<String>,
        library_id: String,
    ) -> Result<usize, String> {
        fetch_blocks_invite_only(self.inner.clone(), &root_cid, want_cids, &library_id).await
    }

    pub fn invite_addrs(&self, root_cid: &str) -> Vec<String> {
        self.inner
            .read()
            .invite_dial_addrs
            .get(root_cid)
            .cloned()
            .unwrap_or_default()
    }
}

fn seed_from_index(inner: &Arc<RwLock<SwarmInner>>, root_cid: &str, library_id: &str) -> Result<(), String> {
    if !is_safe_library_id(library_id) {
        return Err("unsafe library id".into());
    }
    if inner.read().libraries.get(root_cid).map(|l| l.library_id == library_id) == Some(true) {
        inner.write().seeding.insert(root_cid.to_string());
        return Ok(());
    }
    let (app_data, secret) = {
        let r = inner.read();
        (r.app_data.clone(), r.identity.x25519_secret())
    };
    let index = LibraryIndex::load(&app_data).map_err(|e| e.to_string())?;
    let rec = index.get(library_id).ok_or("library not found")?;
    if rec.root_cid != root_cid {
        return Err("root cid does not match library".into());
    }
    let root_key = unwrap_for_peer(&rec.local_wrapped_key, &secret).map_err(|e| e.to_string())?;
    let mut w = inner.write();
    w.libraries.insert(
        root_cid.to_string(),
        KnownLibrary {
            library_id: library_id.to_string(),
            auth_key: LibraryAuthKey::derive(&root_key, root_cid),
            expected_peer_id: None,
        },
    );
    w.seeding.insert(root_cid.to_string());
    Ok(())
}

fn limits_of(inner: &Arc<RwLock<SwarmInner>>) -> Limits {
    inner.read().limits.clone()
}

async fn serve_inbound(
    inner: Arc<RwLock<SwarmInner>>,
    stream: TcpStream,
    addr: SocketAddr,
) -> Result<(), String> {
    let limits = limits_of(&inner);
    let identity = inner.read().identity.clone();
    let hs = handshake(stream, &identity, false, None, &limits)
        .await
        .map_err(|e| e.to_string())?;
    session_loop(inner, hs, Some(addr.to_string()), false, HashSet::new()).await
}

/// Handshake + mutual library proof as the dialing side.
async fn connect_and_auth(
    inner: &Arc<RwLock<SwarmInner>>,
    root_cid: &str,
    addr: &str,
) -> Result<Handshaken<TcpStream>, String> {
    let (host, port) = parse_tcp_multiaddr(addr).ok_or_else(|| format!("bad address {addr}"))?;
    let host = if host == "0.0.0.0" { "127.0.0.1".to_string() } else { host };
    let limits = limits_of(inner);
    let (identity, expected) = {
        let r = inner.read();
        let lib = r
            .libraries
            .get(root_cid)
            .ok_or("library is not registered with the swarm")?;
        (r.identity.clone(), lib.expected_peer_id.clone())
    };

    let stream = timeout(limits.connect_timeout, TcpStream::connect((host.as_str(), port)))
        .await
        .map_err(|_| "connect timed out".to_string())?
        .map_err(|e| format!("connect failed: {e}"))?;
    let _ = stream.set_nodelay(true);

    let mut hs = handshake(stream, &identity, true, expected.as_deref(), &limits)
        .await
        .map_err(|e| e.to_string())?;

    let proof = {
        let r = inner.read();
        let lib = r.libraries.get(root_cid).ok_or("library was unregistered")?;
        lib.auth_key
            .prove(ProofRole::Initiator, &hs.handshake_hash, root_cid)
    };
    hs.stream
        .send(
            &P2pMessage::Control(ControlMessage::Auth {
                root_cid: root_cid.to_string(),
                proof_hex: proof,
            }),
            &limits,
        )
        .await
        .map_err(|e| e.to_string())?;
    match hs
        .stream
        .recv(MAX_CONTROL_MESSAGE, limits.auth_timeout, &limits)
        .await
        .map_err(|e| e.to_string())?
    {
        P2pMessage::Control(ControlMessage::AuthOk { root_cid: r, proof_hex }) if r == root_cid => {
            let ok = inner
                .read()
                .libraries
                .get(root_cid)
                .map(|lib| {
                    lib.auth_key
                        .verify(ProofRole::Responder, &hs.handshake_hash, root_cid, &proof_hex)
                })
                .unwrap_or(false);
            if !ok {
                return Err("seeder failed library authentication".into());
            }
        }
        P2pMessage::Control(ControlMessage::Error { message }) => {
            return Err(format!("seeder refused: {message}"));
        }
        _ => return Err("unexpected reply to authentication".into()),
    }
    Ok(hs)
}

/// Long-lived session opened by an invite dial (shows the seeder as a connected peer and
/// lets it request chunks we hold).
async fn dial_session(inner: Arc<RwLock<SwarmInner>>, root_cid: String, addr: String) -> Result<(), String> {
    let hs = connect_and_auth(&inner, &root_cid, &addr).await?;
    let mut authed = HashSet::new();
    authed.insert(root_cid);
    session_loop(inner, hs, Some(addr), true, authed).await
}

fn mark_peer(inner: &Arc<RwLock<SwarmInner>>, peer_id: &str, addr: Option<&String>, dialer: bool) {
    let mut w = inner.write();
    *w.peer_conns.entry(peer_id.to_string()).or_insert(0) += 1;
    let entry = w.peers.entry(peer_id.to_string()).or_insert_with(|| SwarmPeerStatus {
        peer_id: peer_id.to_string(),
        addrs: addr.cloned().into_iter().collect(),
        connected: true,
        transfer_bytes: 0,
        role: if dialer { "invite-dial" } else { "inbound" }.into(),
    });
    entry.connected = true;
}

fn unmark_peer(inner: &Arc<RwLock<SwarmInner>>, peer_id: &str) {
    let mut w = inner.write();
    let remaining = match w.peer_conns.get_mut(peer_id) {
        Some(n) => {
            *n = n.saturating_sub(1);
            *n
        }
        None => 0,
    };
    if remaining == 0 {
        w.peer_conns.remove(peer_id);
        if let Some(p) = w.peers.get_mut(peer_id) {
            p.connected = false;
        }
    }
}

async fn send_control<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut SecureStream<S>,
    msg: ControlMessage,
    limits: &Limits,
) -> Result<(), String> {
    stream
        .send(&P2pMessage::Control(msg), limits)
        .await
        .map_err(|e| e.to_string())
}

/// Serve requests from an authenticated peer. A peer that has not proven membership of a
/// library gets nothing for it. `authed` holds the roots proven so far on this connection.
async fn session_loop<S: AsyncRead + AsyncWrite + Unpin>(
    inner: Arc<RwLock<SwarmInner>>,
    hs: Handshaken<S>,
    addr_hint: Option<String>,
    dialer: bool,
    mut authed: HashSet<String>,
) -> Result<(), String> {
    let limits = limits_of(&inner);
    let Handshaken {
        mut stream,
        remote_peer_id,
        handshake_hash,
        ..
    } = hs;
    let mut counted = false;
    if !authed.is_empty() {
        mark_peer(&inner, &remote_peer_id, addr_hint.as_ref(), dialer);
        counted = true;
    }
    let mut bucket = TokenBucket::new(limits.want_burst, limits.want_refill_per_sec, Instant::now());
    let mut violations = 0u32;

    let result: Result<(), String> = async {
        loop {
            let wait = if authed.is_empty() {
                limits.auth_timeout
            } else {
                limits.session_idle_timeout
            };
            let msg = match stream.recv(MAX_CONTROL_MESSAGE, wait, &limits).await {
                Ok(m) => m,
                Err(e) => return Err(e.to_string()),
            };
            let P2pMessage::Control(ctrl) = msg else {
                let _ = send_control(&mut stream, ControlMessage::Error { message: "unexpected block".into() }, &limits).await;
                return Err("peer sent an unsolicited block".into());
            };
            match ctrl {
                ControlMessage::Auth { root_cid, proof_hex } => {
                    if dialer || authed.len() >= MAX_LIBRARIES_PER_CONNECTION {
                        let _ = send_control(&mut stream, ControlMessage::Error { message: "authentication failed".into() }, &limits).await;
                        return Err("unexpected or excess Auth".into());
                    }
                    let reply = {
                        let r = inner.read();
                        match r.libraries.get(&root_cid) {
                            Some(lib)
                                if r.seeding.contains(&root_cid)
                                    && lib.auth_key.verify(
                                        ProofRole::Initiator,
                                        &handshake_hash,
                                        &root_cid,
                                        &proof_hex,
                                    ) =>
                            {
                                Some(lib.auth_key.prove(ProofRole::Responder, &handshake_hash, &root_cid))
                            }
                            _ => None,
                        }
                    };
                    // One generic failure for unknown library and bad proof alike.
                    let Some(proof) = reply else {
                        let _ = send_control(&mut stream, ControlMessage::Error { message: "authentication failed".into() }, &limits).await;
                        return Err("library authentication failed".into());
                    };
                    send_control(
                        &mut stream,
                        ControlMessage::AuthOk { root_cid: root_cid.clone(), proof_hex: proof },
                        &limits,
                    )
                    .await?;
                    authed.insert(root_cid);
                    if !counted {
                        mark_peer(&inner, &remote_peer_id, addr_hint.as_ref(), dialer);
                        counted = true;
                    }
                }
                ControlMessage::Want { root_cid, cids } => {
                    if !authed.contains(&root_cid) {
                        let _ = send_control(&mut stream, ControlMessage::Error { message: "not authorized".into() }, &limits).await;
                        return Err("chunk request for a library the peer is not a member of".into());
                    }
                    let wait = bucket.take(Instant::now());
                    if !wait.is_zero() {
                        tokio::time::sleep(wait).await;
                    }
                    let bad = cids.is_empty()
                        || cids.len() > MAX_CIDS_PER_WANT
                        || !cids.iter().all(|c| is_valid_cid(c));
                    if bad {
                        violations += 1;
                        let _ = send_control(&mut stream, ControlMessage::Error { message: "bad request".into() }, &limits).await;
                        if violations >= limits.max_violations {
                            return Err("too many bad requests".into());
                        }
                        continue;
                    }
                    serve_want(&inner, &mut stream, &remote_peer_id, &root_cid, cids, &limits).await?;
                }
                ControlMessage::AuthOk { .. } | ControlMessage::Missing { .. } => {
                    violations += 1;
                    if violations >= limits.max_violations {
                        return Err("too many unexpected messages".into());
                    }
                }
                ControlMessage::Error { message } => {
                    eprintln!("p2p peer error: {message}");
                }
            }
        }
    }
    .await;

    if counted {
        unmark_peer(&inner, &remote_peer_id);
    }
    result
}

async fn serve_want<S: AsyncRead + AsyncWrite + Unpin>(
    inner: &Arc<RwLock<SwarmInner>>,
    stream: &mut SecureStream<S>,
    remote_peer_id: &str,
    root_cid: &str,
    cids: Vec<String>,
    limits: &Limits,
) -> Result<(), String> {
    let store_root = {
        let r = inner.read();
        match (r.libraries.get(root_cid), r.seeding.contains(root_cid)) {
            (Some(lib), true) => Some(library_dir(&r.app_data, &lib.library_id).join("chunks")),
            _ => None,
        }
    };
    let Some(chunks_dir) = store_root else {
        return send_control(
            stream,
            ControlMessage::Missing { root_cid: root_cid.to_string(), cids },
            limits,
        )
        .await;
    };

    let mut missing = Vec::new();
    for cid in cids {
        // `cid` is validated hex, so it cannot escape this library's chunk directory.
        let data = match tokio::fs::read(chunks_dir.join(&cid)).await {
            Ok(d) if d.len() <= MAX_BLOCK_BYTES => d,
            _ => {
                missing.push(cid);
                continue;
            }
        };
        let len = data.len() as u64;
        stream
            .send(&P2pMessage::Block { cid, data }, limits)
            .await
            .map_err(|e| e.to_string())?;
        let mut w = inner.write();
        w.bytes_sent += len;
        if let Some(p) = w.peers.get_mut(remote_peer_id) {
            p.transfer_bytes += len;
        }
    }
    if !missing.is_empty() {
        send_control(
            stream,
            ControlMessage::Missing { root_cid: root_cid.to_string(), cids: missing },
            limits,
        )
        .await?;
    }
    Ok(())
}

/// Fetch chunks by dialing **only** invite-embedded multiaddrs for this root_cid.
async fn fetch_blocks_invite_only(
    inner: Arc<RwLock<SwarmInner>>,
    root_cid: &str,
    want_cids: Vec<String>,
    library_id: &str,
) -> Result<usize, String> {
    if !is_safe_library_id(library_id) {
        return Err("unsafe library id".into());
    }
    let addrs: Vec<String> = inner
        .read()
        .invite_dial_addrs
        .get(root_cid)
        .cloned()
        .unwrap_or_default();
    if addrs.is_empty() {
        return Err(
            "private mode: no invite dial addresses for this library (paste invite with seederAddrs)"
                .into(),
        );
    }
    if let Some(bad) = want_cids.iter().find(|c| !is_valid_cid(c)) {
        return Err(format!("invalid chunk id {bad:?}"));
    }

    let limits = limits_of(&inner);
    let store_path = {
        let r = inner.read();
        library_dir(&r.app_data, library_id)
    };
    let store = ChunkStore::open(store_path).map_err(|e| e.to_string())?;

    let mut got = 0usize;
    let mut last_err: Option<String> = None;
    for addr in addrs {
        let still_need: Vec<String> = want_cids.iter().filter(|c| !store.has(c)).cloned().collect();
        if still_need.is_empty() {
            break;
        }
        let mut hs = match connect_and_auth(&inner, root_cid, &addr).await {
            Ok(h) => h,
            Err(e) => {
                last_err = Some(e);
                continue;
            }
        };
        match pull_blocks(&inner, &mut hs.stream, root_cid, &still_need, &store, &limits).await {
            Ok(n) => got += n,
            Err(e) => last_err = Some(e),
        }
        if want_cids.iter().all(|c| store.has(c)) {
            break;
        }
    }

    match (got, last_err) {
        (0, Some(e)) => Err(e),
        _ => Ok(got),
    }
}

async fn pull_blocks<S: AsyncRead + AsyncWrite + Unpin>(
    inner: &Arc<RwLock<SwarmInner>>,
    stream: &mut SecureStream<S>,
    root_cid: &str,
    need: &[String],
    store: &ChunkStore,
    limits: &Limits,
) -> Result<usize, String> {
    let mut got = 0usize;
    for batch in need.chunks(MAX_CIDS_PER_WANT) {
        send_control(
            stream,
            ControlMessage::Want {
                root_cid: root_cid.to_string(),
                cids: batch.to_vec(),
            },
            limits,
        )
        .await?;
        let mut pending: HashSet<String> = batch.iter().cloned().collect();
        while !pending.is_empty() {
            let msg = stream
                .recv(MAX_BLOCK_BYTES + 64, limits.message_base_timeout, limits)
                .await
                .map_err(|e| e.to_string())?;
            match msg {
                P2pMessage::Block { cid, data } => {
                    if !pending.remove(&cid) {
                        return Err("seeder sent a chunk we did not request".into());
                    }
                    if cid_of_ciphertext(&data) != cid {
                        return Err("seeder sent a chunk that does not match its id".into());
                    }
                    store.put_raw(&data).map_err(|e| e.to_string())?;
                    got += 1;
                    inner.write().bytes_received += data.len() as u64;
                }
                P2pMessage::Control(ControlMessage::Missing { cids, .. }) => {
                    for c in cids {
                        pending.remove(&c);
                    }
                }
                P2pMessage::Control(ControlMessage::Error { message }) => return Err(message),
                _ => return Err("unexpected message from seeder".into()),
            }
        }
    }
    Ok(got)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::p2p::keys::LibraryRootKey;
    use crate::p2p::transport::TransportError;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct Node {
        swarm: SwarmHandle,
        identity: PeerIdentity,
        dir: PathBuf,
    }

    impl Drop for Node {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("cb-swarm-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn test_limits() -> Limits {
        Limits {
            connect_timeout: Duration::from_secs(2),
            handshake_timeout: Duration::from_millis(600),
            auth_timeout: Duration::from_millis(600),
            session_idle_timeout: Duration::from_secs(5),
            max_inbound_per_ip: 16,
            record_timeout: Duration::from_millis(500),
            message_base_timeout: Duration::from_secs(3),
            ..Limits::default()
        }
    }

    async fn node(tag: &str, limits: Limits) -> Node {
        let dir = temp_dir(tag);
        let identity = PeerIdentity::generate(tag);
        let cfg = SwarmConfig {
            port: 0,
            limits,
            ..SwarmConfig::default()
        };
        let swarm = SwarmHandle::start_with(identity.clone(), dir.clone(), cfg).await.unwrap();
        Node { swarm, identity, dir }
    }

    /// Create a library with `n` chunks in `owner`'s store and start seeding it.
    fn seed_library(owner: &Node, library_id: &str, root_key: &LibraryRootKey, n: usize) -> (String, Vec<Vec<u8>>, Vec<String>) {
        let store = ChunkStore::open(library_dir(&owner.dir, library_id)).unwrap();
        let root_cid = store.put_raw(format!("manifest ciphertext {library_id}").as_bytes()).unwrap();
        let mut blobs = Vec::new();
        let mut cids = Vec::new();
        for i in 0..n {
            let blob = vec![i as u8 + library_id.as_bytes()[library_id.len() - 1]; 70_000 + i];
            cids.push(store.put_raw(&blob).unwrap());
            blobs.push(blob);
        }
        owner.swarm.register_library(&root_cid, library_id, root_key, None).unwrap();
        owner.swarm.seed_library(root_cid.clone(), library_id.to_string());
        (root_cid, blobs, cids)
    }

    fn join(client: &Node, seeder: &Node, root_cid: &str, library_id: &str, key: &LibraryRootKey) {
        client
            .swarm
            .register_library(root_cid, library_id, key, Some(seeder.identity.peer_id.clone()))
            .unwrap();
        let addr = multiaddr_tcp("127.0.0.1", seeder.swarm.local_port());
        client.swarm.dial_invite_addrs_only(root_cid, vec![addr]);
    }

    impl SwarmHandle {
        /// Test helper: record dial addresses without spawning a session.
        fn dial_invite_addrs_only(&self, root_cid: &str, addrs: Vec<String>) {
            self.inner
                .write()
                .invite_dial_addrs
                .insert(root_cid.to_string(), addrs);
        }
    }

    async fn raw_client(
        seeder: &Node,
        id: &PeerIdentity,
        limits: &Limits,
    ) -> Result<Handshaken<TcpStream>, TransportError> {
        let s = TcpStream::connect(("127.0.0.1", seeder.swarm.local_port())).await.unwrap();
        handshake(s, id, true, None, limits).await
    }

    fn control(c: ControlMessage) -> P2pMessage {
        P2pMessage::Control(c)
    }

    async fn auth(hs: &mut Handshaken<TcpStream>, key: &LibraryRootKey, root: &str, l: &Limits) -> P2pMessage {
        let k = LibraryAuthKey::derive(key, root);
        let proof = k.prove(ProofRole::Initiator, &hs.handshake_hash, root);
        hs.stream
            .send(&control(ControlMessage::Auth { root_cid: root.into(), proof_hex: proof }), l)
            .await
            .unwrap();
        hs.stream
            .recv(MAX_CONTROL_MESSAGE, Duration::from_secs(3), l)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn member_fetches_chunks_over_encrypted_channel() {
        let l = test_limits();
        let seeder = node("seeder", l.clone()).await;
        let client = node("client", l.clone()).await;
        let key = LibraryRootKey::random();
        let (root, blobs, cids) = seed_library(&seeder, "lib-a", &key, 3);
        join(&client, &seeder, &root, "lib-a", &key);

        let mut want = vec![root.clone()];
        want.extend(cids.clone());
        let got = client.swarm.fetch_missing(root.clone(), want, "lib-a".into()).await.unwrap();
        assert_eq!(got, 4);
        let store = ChunkStore::open(library_dir(&client.dir, "lib-a")).unwrap();
        for (cid, blob) in cids.iter().zip(&blobs) {
            assert_eq!(&store.get_raw(cid).unwrap(), blob);
        }
        // The seeder now lists the client as an authenticated peer.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(seeder.swarm.status().bytes_sent > 200_000);
    }

    #[tokio::test]
    async fn non_member_cannot_authenticate_or_fetch() {
        let l = test_limits();
        let seeder = node("seeder", l.clone()).await;
        let intruder = node("intruder", l.clone()).await;
        let key = LibraryRootKey::random();
        let (root, _blobs, cids) = seed_library(&seeder, "lib-a", &key, 1);

        // Knows the root cid (e.g. from a leaked invite) but not the library key.
        let wrong = LibraryRootKey::random();
        join(&intruder, &seeder, &root, "lib-a", &wrong);
        let err = intruder
            .swarm
            .fetch_missing(root.clone(), cids.clone(), "lib-a".into())
            .await
            .unwrap_err();
        assert!(err.contains("refused") || err.contains("authentication"), "{err}");
        let store = ChunkStore::open(library_dir(&intruder.dir, "lib-a")).unwrap();
        assert!(!store.has(&cids[0]));
        assert!(seeder.swarm.status().peers.is_empty());
    }

    #[tokio::test]
    async fn dialer_rejects_seeder_with_wrong_identity() {
        let l = test_limits();
        let seeder = node("seeder", l.clone()).await;
        let client = node("client", l.clone()).await;
        let key = LibraryRootKey::random();
        let (root, _b, cids) = seed_library(&seeder, "lib-a", &key, 1);
        let impostor = PeerIdentity::generate("not-the-seeder");
        client
            .swarm
            .register_library(&root, "lib-a", &key, Some(impostor.peer_id.clone()))
            .unwrap();
        client
            .swarm
            .dial_invite_addrs_only(&root, vec![multiaddr_tcp("127.0.0.1", seeder.swarm.local_port())]);
        let err = client.swarm.fetch_missing(root, cids, "lib-a".into()).await.unwrap_err();
        assert!(err.contains("handshake"), "{err}");
    }

    #[tokio::test]
    async fn unauthorized_chunk_requests_are_refused() {
        let l = test_limits();
        let seeder = node("seeder", l.clone()).await;
        let key_a = LibraryRootKey::random();
        let key_b = LibraryRootKey::random();
        let (root_a, _ba, cids_a) = seed_library(&seeder, "lib-a", &key_a, 1);
        let (root_b, _bb, cids_b) = seed_library(&seeder, "lib-b", &key_b, 1);
        let id = PeerIdentity::generate("member-of-a");

        // 1. Want before any Auth.
        let mut hs = raw_client(&seeder, &id, &l).await.unwrap();
        hs.stream
            .send(&control(ControlMessage::Want { root_cid: root_a.clone(), cids: cids_a.clone() }), &l)
            .await
            .unwrap();
        let reply = hs.stream.recv(MAX_CONTROL_MESSAGE, Duration::from_secs(2), &l).await.unwrap();
        assert_eq!(reply, control(ControlMessage::Error { message: "not authorized".into() }));
        assert!(hs.stream.recv(MAX_CONTROL_MESSAGE, Duration::from_secs(2), &l).await.is_err());

        // 2. Member of A asks for library B's root: refused and dropped.
        let mut hs = raw_client(&seeder, &id, &l).await.unwrap();
        assert!(matches!(
            auth(&mut hs, &key_a, &root_a, &l).await,
            P2pMessage::Control(ControlMessage::AuthOk { .. })
        ));
        hs.stream
            .send(&control(ControlMessage::Want { root_cid: root_b.clone(), cids: cids_b.clone() }), &l)
            .await
            .unwrap();
        let reply = hs.stream.recv(MAX_CONTROL_MESSAGE, Duration::from_secs(2), &l).await.unwrap();
        assert_eq!(reply, control(ControlMessage::Error { message: "not authorized".into() }));

        // 3. Member of A names its own root but a chunk id from library B: not served.
        let mut hs = raw_client(&seeder, &id, &l).await.unwrap();
        auth(&mut hs, &key_a, &root_a, &l).await;
        hs.stream
            .send(&control(ControlMessage::Want { root_cid: root_a.clone(), cids: cids_b.clone() }), &l)
            .await
            .unwrap();
        let reply = hs.stream.recv(MAX_CONTROL_MESSAGE, Duration::from_secs(2), &l).await.unwrap();
        assert_eq!(reply, control(ControlMessage::Missing { root_cid: root_a.clone(), cids: cids_b.clone() }));

        // 4. Auth for B using A's key is rejected.
        let mut hs = raw_client(&seeder, &id, &l).await.unwrap();
        let reply = auth(&mut hs, &key_a, &root_b, &l).await;
        assert!(matches!(reply, P2pMessage::Control(ControlMessage::Error { .. })));

        // 5. Path traversal in a chunk id.
        let mut hs = raw_client(&seeder, &id, &l).await.unwrap();
        auth(&mut hs, &key_a, &root_a, &l).await;
        hs.stream
            .send(
                &control(ControlMessage::Want {
                    root_cid: root_a.clone(),
                    cids: vec!["../../../../etc/passwd".into()],
                }),
                &l,
            )
            .await
            .unwrap();
        let reply = hs.stream.recv(MAX_CONTROL_MESSAGE, Duration::from_secs(2), &l).await.unwrap();
        assert_eq!(reply, control(ControlMessage::Error { message: "bad request".into() }));
        assert_eq!(seeder.swarm.status().bytes_sent, 0);
    }

    #[tokio::test]
    async fn plaintext_and_garbage_clients_get_nothing() {
        let l = test_limits();
        let seeder = node("seeder", l.clone()).await;
        let key = LibraryRootKey::random();
        let (_root, _b, _c) = seed_library(&seeder, "lib-a", &key, 1);

        let mut s = TcpStream::connect(("127.0.0.1", seeder.swarm.local_port())).await.unwrap();
        let v1 = br#"{"type":"identify","peerId":"x","publicKeyHex":"00","protocolVersion":1,"listenAddrs":[]}"#;
        s.write_all(&(v1.len() as u32).to_be_bytes()).await.unwrap();
        s.write_all(v1).await.unwrap();
        let mut buf = [0u8; 64];
        let n = timeout(Duration::from_secs(3), s.read(&mut buf)).await.unwrap_or(Ok(0)).unwrap_or(0);
        // The server never speaks plaintext JSON back.
        assert!(!buf[..n].windows(8).any(|w| w == b"identify"));
        assert!(seeder.swarm.status().peers.is_empty());
    }

    #[tokio::test]
    async fn oversized_message_drops_connection() {
        let l = test_limits();
        let seeder = node("seeder", l.clone()).await;
        let key = LibraryRootKey::random();
        let (root, _b, _c) = seed_library(&seeder, "lib-a", &key, 1);
        let id = PeerIdentity::generate("c");
        let mut hs = raw_client(&seeder, &id, &l).await.unwrap();
        auth(&mut hs, &key, &root, &l).await;
        let huge = vec![b'a'; MAX_CONTROL_MESSAGE + 1];
        let _ = hs.stream.send_bytes(&huge, &l).await;
        let r = hs.stream.recv(MAX_CONTROL_MESSAGE, Duration::from_secs(2), &l).await;
        assert!(r.is_err(), "server must close instead of replying");
    }

    #[tokio::test]
    async fn silent_connections_time_out() {
        let l = test_limits();
        let seeder = node("seeder", l.clone()).await;
        // Never sends a handshake byte.
        let mut s = TcpStream::connect(("127.0.0.1", seeder.swarm.local_port())).await.unwrap();
        let mut buf = [0u8; 8];
        let started = Instant::now();
        let n = timeout(Duration::from_secs(3), s.read(&mut buf)).await.expect("server closed it").unwrap_or(0);
        assert_eq!(n, 0);
        assert!(started.elapsed() < Duration::from_secs(2));

        // Handshakes but never authenticates.
        let id = PeerIdentity::generate("idle");
        let mut hs = raw_client(&seeder, &id, &l).await.unwrap();
        let started = Instant::now();
        let r = hs.stream.recv(MAX_CONTROL_MESSAGE, Duration::from_secs(3), &l).await;
        assert!(r.is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn connection_caps_are_enforced() {
        let mut l = test_limits();
        l.max_inbound = 2;
        l.max_inbound_per_ip = 2;
        l.handshake_timeout = Duration::from_secs(5);
        let seeder = node("seeder", l.clone()).await;
        let port = seeder.swarm.local_port();
        let _a = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let _b = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let mut c = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let mut buf = [0u8; 1];
        let n = timeout(Duration::from_secs(2), c.read(&mut buf)).await.expect("closed promptly").unwrap_or(0);
        assert_eq!(n, 0, "third connection is dropped without waiting for a handshake");
        // Freed slots are reusable.
        drop(_a);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let id = PeerIdentity::generate("late");
        assert!(raw_client(&seeder, &id, &l).await.is_ok());
    }

    #[tokio::test]
    async fn default_bind_is_loopback_only() {
        let l = test_limits();
        let seeder = node("seeder", l).await;
        let st = seeder.swarm.status();
        assert_eq!(st.exposure, "loopback");
        assert!(st.listen_addrs.iter().all(|a| a.contains("127.0.0.1")));
        assert!(!seeder.swarm.listen_addrs().iter().any(|a| a.contains("0.0.0.0")));
    }

    #[test]
    fn token_bucket_throttles() {
        let t0 = Instant::now();
        let mut b = TokenBucket::new(2.0, 10.0, t0);
        assert!(b.take(t0).is_zero());
        assert!(b.take(t0).is_zero());
        let wait = b.take(t0);
        assert!(wait > Duration::from_millis(80) && wait < Duration::from_millis(120), "{wait:?}");
        assert!(b.take(t0 + Duration::from_secs(10)).is_zero());
    }

    #[test]
    fn library_id_validation() {
        assert!(is_safe_library_id("lib-0f3a_9"));
        assert!(!is_safe_library_id("../x"));
        assert!(!is_safe_library_id(""));
        assert!(!is_safe_library_id("a/b"));
    }
}
