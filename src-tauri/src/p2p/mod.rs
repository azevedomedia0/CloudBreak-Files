//! Serverless E2EE P2P media library sharing.
//!
//! Identity (Ed25519), library key wrapping, content-addressed encrypted chunks,
//! signed invites, and a Want/Block swarm over a Noise-encrypted, mutually authenticated
//! TCP transport (only library members are served; loopback-only unless opted in).
//! **Private mode (all libraries):** invite-dial only — no DHT, STUN, or peer announce.

pub mod auth;
pub mod chunk_store;
pub mod commands;
pub mod identity;
pub mod invite;
pub mod keys;
pub mod library_store;
pub mod manifest;
pub mod protocol;
pub mod swarm;
pub mod swarm_config;
pub mod transport;

pub use commands::P2pState;
