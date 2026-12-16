//! Where the swarm listens. The default is loopback only; exposing the port to a network is
//! an explicit choice (`p2p_swarm.json` in the app data folder, or `CLOUDBREAK_P2P_LISTEN`).
//!
//! ```json
//! { "listen": "loopback" | "lan" | "192.168.1.20", "port": 7421, "advertise": ["192.168.1.20"] }
//! ```
//! - `loopback` (default): bind 127.0.0.1. Reachable only from this machine.
//! - `lan`: bind 0.0.0.0 and put the detected LAN address (or `advertise`) in new invites.
//! - an IP address: bind exactly that interface and advertise it.
//!
//! Even when exposed, every connection still needs the Noise handshake and a library
//! membership proof (see `transport.rs` and `auth.rs`).

use crate::p2p::protocol::{Limits, DEFAULT_PORT};
use serde::Deserialize;
use std::net::{IpAddr, Ipv4Addr};
use std::path::Path;

pub const CONFIG_FILE: &str = "p2p_swarm.json";
pub const ENV_LISTEN: &str = "CLOUDBREAK_P2P_LISTEN";
pub const ENV_PORT: &str = "CLOUDBREAK_P2P_PORT";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListenMode {
    Loopback,
    Lan,
    Addr(IpAddr),
}

impl ListenMode {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "" | "loopback" | "localhost" => Some(Self::Loopback),
            "lan" => Some(Self::Lan),
            other => other.parse::<IpAddr>().ok().map(Self::Addr),
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Loopback => "loopback",
            Self::Lan => "lan",
            Self::Addr(ip) if ip.is_loopback() => "loopback",
            Self::Addr(_) => "address",
        }
    }

    pub fn bind_ip(&self) -> IpAddr {
        match self {
            Self::Loopback => IpAddr::V4(Ipv4Addr::LOCALHOST),
            Self::Lan => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            Self::Addr(ip) => *ip,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SwarmConfig {
    pub listen: ListenMode,
    pub port: u16,
    /// Extra hosts to publish in invites (e.g. a forwarded public address).
    pub advertise: Vec<String>,
    pub limits: Limits,
}

impl Default for SwarmConfig {
    fn default() -> Self {
        Self {
            listen: ListenMode::Loopback,
            port: DEFAULT_PORT,
            advertise: Vec::new(),
            limits: Limits::default(),
        }
    }
}

#[derive(Deserialize, Default)]
struct ConfigFile {
    listen: Option<String>,
    port: Option<u16>,
    advertise: Option<Vec<String>>,
}

impl SwarmConfig {
    /// Unreadable or invalid settings fall back to loopback, never to a wider bind.
    pub fn load(app_data: &Path) -> Self {
        let mut cfg = Self::default();
        match std::fs::read_to_string(app_data.join(CONFIG_FILE)) {
            Ok(text) => match serde_json::from_str::<ConfigFile>(&text) {
                Ok(f) => cfg.apply(f.listen.as_deref(), f.port, f.advertise),
                Err(e) => eprintln!("p2p: ignoring invalid {CONFIG_FILE}: {e}"),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => eprintln!("p2p: cannot read {CONFIG_FILE}: {e}"),
        }
        let env_listen = std::env::var(ENV_LISTEN).ok();
        let env_port = std::env::var(ENV_PORT).ok().and_then(|p| p.parse().ok());
        cfg.apply(env_listen.as_deref(), env_port, None);
        cfg
    }

    fn apply(&mut self, listen: Option<&str>, port: Option<u16>, advertise: Option<Vec<String>>) {
        if let Some(l) = listen {
            match ListenMode::parse(l) {
                Some(mode) => self.listen = mode,
                None => eprintln!("p2p: unknown listen mode {l:?}; staying on loopback"),
            }
        }
        if let Some(p) = port {
            self.port = p;
        }
        if let Some(a) = advertise {
            self.advertise = a;
        }
    }
}

/// Primary outbound interface address, found without sending any packet.
pub fn detect_lan_ip() -> Option<IpAddr> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("192.0.2.1:9").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_is_loopback() {
        let c = SwarmConfig::default();
        assert_eq!(c.listen, ListenMode::Loopback);
        assert_eq!(c.listen.bind_ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));
    }

    #[test]
    fn parse_modes() {
        assert_eq!(ListenMode::parse("LAN"), Some(ListenMode::Lan));
        assert_eq!(ListenMode::parse("loopback"), Some(ListenMode::Loopback));
        assert_eq!(
            ListenMode::parse("192.168.1.5"),
            Some(ListenMode::Addr("192.168.1.5".parse().unwrap()))
        );
        assert_eq!(ListenMode::parse("everywhere"), None);
    }

    #[test]
    fn invalid_file_falls_back_to_loopback() {
        let dir = std::env::temp_dir().join(format!("cb-swarm-cfg-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(CONFIG_FILE), r#"{"listen":"0.0.0.0/0 please"}"#).unwrap();
        assert_eq!(SwarmConfig::load(&dir).listen, ListenMode::Loopback);
        std::fs::write(dir.join(CONFIG_FILE), "not json").unwrap();
        assert_eq!(SwarmConfig::load(&dir).listen, ListenMode::Loopback);
        std::fs::write(dir.join(CONFIG_FILE), r#"{"listen":"lan","port":9000}"#).unwrap();
        let c = SwarmConfig::load(&dir);
        assert_eq!((c.listen, c.port), (ListenMode::Lan, 9000));
        let _ = std::fs::remove_dir_all(dir);
    }
}
