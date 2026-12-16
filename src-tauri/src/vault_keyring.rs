//! Vault keyring: a random 256-bit vault key wrapped by the passphrase, plus the recovery-key text format.
//!
//! The vault key is the AES-256-GCM key used for every vault file. Because files are encrypted with this
//! key, not with a key derived straight from the passphrase, the passphrase can change without
//! re-encrypting anything. The recovery key is this same key in a typo-safe text form, so it can
//! rebuild vault access when `vault.json` is lost. Keep the formats in sync with `src/services/rustBridge.ts`.
use crate::crypto::{
    compute_key_fingerprint, derive_key_with, hex_array_12, hex_array_16, validate_passphrase, CryptoError,
    KEY_LEN, NONCE_LEN, PBKDF2_ITERATIONS, SALT_LEN,
};
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use rand::RngCore;
use sha2::{Digest, Sha256};
use zeroize::Zeroize;

pub const KEYRING_VERSION: u32 = 2;
const KEK_DOMAIN: &[u8] = b"cloudbreak-vault-kek";
const KEYRING_AAD: &[u8] = b"cloudbreak-vault-keyring-v2";
const KDF_NAME: &str = "PBKDF2-HMAC-SHA256";
const WRAPPED_LEN: usize = KEY_LEN + 16;
const RECOVERY_PREFIX: &str = "CBRK1";
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KdfParams {
    pub algorithm: String,
    pub iterations: u32,
    #[serde(with = "hex_array_16")]
    pub salt: [u8; SALT_LEN],
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrappedKey {
    #[serde(with = "hex_array_12")]
    pub nonce: [u8; NONCE_LEN],
    /// Hex of the 32-byte vault key plus the 16-byte GCM tag.
    pub ciphertext: String,
}

/// What `vault.json` holds for a vault with a keyring. No passphrase and no plain key.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Keyring {
    pub version: u32,
    pub kdf: KdfParams,
    pub wrapped_key: WrappedKey,
    pub key_fingerprint: String,
}

fn kek(passphrase: &str, kdf: &KdfParams) -> [u8; KEY_LEN] {
    let mut salt = KEK_DOMAIN.to_vec();
    salt.extend_from_slice(&kdf.salt);
    derive_key_with(passphrase, &salt, kdf.iterations)
}

/// Wrap an existing vault key under a passphrase, with a fresh salt and nonce.
pub fn wrap_key(passphrase: &str, key: &[u8; KEY_LEN]) -> Result<Keyring, CryptoError> {
    let mut rng = rand::thread_rng();
    let mut salt = [0u8; SALT_LEN];
    let mut nonce = [0u8; NONCE_LEN];
    rng.fill_bytes(&mut salt);
    rng.fill_bytes(&mut nonce);
    wrap_key_with(passphrase, key, salt, nonce)
}

/// `wrap_key` with a caller-supplied salt and nonce (deterministic; for interop tests).
pub fn wrap_key_with(
    passphrase: &str,
    key: &[u8; KEY_LEN],
    salt: [u8; SALT_LEN],
    nonce: [u8; NONCE_LEN],
) -> Result<Keyring, CryptoError> {
    validate_passphrase(passphrase)?;
    let kdf = KdfParams { algorithm: KDF_NAME.into(), iterations: PBKDF2_ITERATIONS, salt };
    let mut wrapping = kek(passphrase, &kdf);
    let cipher = Aes256Gcm::new_from_slice(&wrapping).map_err(|_| CryptoError::InvalidKey);
    wrapping.zeroize();
    let ciphertext = cipher?
        .encrypt(Nonce::from_slice(&nonce), Payload { msg: key, aad: KEYRING_AAD })
        .map_err(|_| CryptoError::EncryptionFailure)?;
    Ok(Keyring {
        version: KEYRING_VERSION,
        kdf,
        wrapped_key: WrappedKey { nonce, ciphertext: hex::encode(ciphertext) },
        key_fingerprint: compute_key_fingerprint(key),
    })
}

/// New random vault key, wrapped under the passphrase.
pub fn create_keyring(passphrase: &str) -> Result<(Keyring, [u8; KEY_LEN]), CryptoError> {
    validate_passphrase(passphrase)?;
    let mut key = [0u8; KEY_LEN];
    rand::thread_rng().fill_bytes(&mut key);
    let keyring = wrap_key(passphrase, &key)?;
    Ok((keyring, key))
}

/// Recover the vault key. A wrong passphrase, changed ciphertext or changed fingerprint all fail.
pub fn unwrap_key(keyring: &Keyring, passphrase: &str) -> Result<[u8; KEY_LEN], CryptoError> {
    if keyring.version != KEYRING_VERSION
        || keyring.kdf.algorithm != KDF_NAME
        || keyring.kdf.iterations == 0
    {
        return Err(CryptoError::InvalidStream);
    }
    let ciphertext = hex::decode(&keyring.wrapped_key.ciphertext)?;
    if ciphertext.len() != WRAPPED_LEN {
        return Err(CryptoError::InvalidStream);
    }
    let mut wrapping = kek(passphrase, &keyring.kdf);
    let cipher = Aes256Gcm::new_from_slice(&wrapping).map_err(|_| CryptoError::InvalidKey);
    wrapping.zeroize();
    let mut plain = cipher?
        .decrypt(
            Nonce::from_slice(&keyring.wrapped_key.nonce),
            Payload { msg: &ciphertext, aad: KEYRING_AAD },
        )
        .map_err(|_| CryptoError::DecryptionFailure)?;
    let result: Result<[u8; KEY_LEN], _> = plain.as_slice().try_into();
    plain.zeroize();
    let key = result.map_err(|_| CryptoError::InvalidStream)?;
    if compute_key_fingerprint(&key) != keyring.key_fingerprint {
        return Err(CryptoError::DecryptionFailure);
    }
    Ok(key)
}

fn recovery_check(key: &[u8; KEY_LEN]) -> [u8; 2] {
    let digest = Sha256::digest([b"cloudbreak-recovery-check".as_slice(), key.as_slice()].concat());
    [digest[0], digest[1]]
}

/// `CBRK1-XXXXX-XXXXX-...`: Crockford base32 of the 32-byte key and a 2-byte check, in groups of five.
pub fn encode_recovery_key(key: &[u8; KEY_LEN]) -> String {
    let mut bytes = key.to_vec();
    bytes.extend_from_slice(&recovery_check(key));
    let mut text = String::new();
    let (mut acc, mut bits) = (0u32, 0u32);
    for b in bytes {
        acc = (acc << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            text.push(CROCKFORD[((acc >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        text.push(CROCKFORD[((acc << (5 - bits)) & 31) as usize] as char);
    }
    let groups: Vec<&str> = text
        .as_bytes()
        .chunks(5)
        .map(|c| std::str::from_utf8(c).unwrap_or(""))
        .collect();
    format!("{RECOVERY_PREFIX}-{}", groups.join("-"))
}

/// Accepts any case, spaces or dashes, and the usual look-alikes (O for 0, I and L for 1).
pub fn decode_recovery_key(text: &str) -> Result<[u8; KEY_LEN], CryptoError> {
    let cleaned: String = text
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect::<String>()
        .to_uppercase();
    let body = cleaned.strip_prefix(RECOVERY_PREFIX).ok_or(CryptoError::InvalidRecoveryKey)?;
    let mut bytes = Vec::with_capacity(KEY_LEN + 2);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in body.chars() {
        let c = match c {
            'O' => '0',
            'I' | 'L' => '1',
            other => other,
        };
        let value = CROCKFORD
            .iter()
            .position(|&x| x as char == c)
            .ok_or(CryptoError::InvalidRecoveryKey)? as u32;
        acc = (acc << 5) | value;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            bytes.push(((acc >> bits) & 0xff) as u8);
        }
    }
    if bytes.len() != KEY_LEN + 2 || acc & ((1 << bits) - 1) != 0 {
        return Err(CryptoError::InvalidRecoveryKey);
    }
    let key: [u8; KEY_LEN] = bytes[..KEY_LEN].try_into().map_err(|_| CryptoError::InvalidRecoveryKey)?;
    if bytes[KEY_LEN..] != recovery_check(&key) {
        return Err(CryptoError::InvalidRecoveryKey);
    }
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASS: &str = "correct horse battery";

    #[test]
    fn wrap_and_unwrap() {
        let (keyring, key) = create_keyring(PASS).unwrap();
        assert_eq!(unwrap_key(&keyring, PASS).unwrap(), key);
        assert!(unwrap_key(&keyring, "another passphrase").is_err());
    }

    #[test]
    fn rewrap_keeps_the_key_and_drops_the_old_passphrase() {
        let (keyring, key) = create_keyring(PASS).unwrap();
        let rewrapped = wrap_key("a brand new passphrase", &unwrap_key(&keyring, PASS).unwrap()).unwrap();
        assert_eq!(unwrap_key(&rewrapped, "a brand new passphrase").unwrap(), key);
        assert!(unwrap_key(&rewrapped, PASS).is_err());
        assert_ne!(rewrapped.kdf.salt, keyring.kdf.salt);
    }

    #[test]
    fn tampered_keyring_is_rejected() {
        let (keyring, _) = create_keyring(PASS).unwrap();
        let mut bad = keyring.clone();
        let mut bytes = hex::decode(&bad.wrapped_key.ciphertext).unwrap();
        bytes[0] ^= 1;
        bad.wrapped_key.ciphertext = hex::encode(bytes);
        assert!(unwrap_key(&bad, PASS).is_err());

        let mut bad = keyring.clone();
        bad.key_fingerprint = "00:00:00:00:00:00:00:00".into();
        assert!(unwrap_key(&bad, PASS).is_err());

        let mut bad = keyring.clone();
        bad.wrapped_key.ciphertext.truncate(20);
        assert!(unwrap_key(&bad, PASS).is_err());

        let mut bad = keyring;
        bad.kdf.iterations = 0;
        assert!(unwrap_key(&bad, PASS).is_err());
    }

    #[test]
    fn keyring_json_has_no_secrets_and_round_trips() {
        let (keyring, key) = create_keyring(PASS).unwrap();
        let json = serde_json::to_string(&keyring).unwrap();
        assert!(!json.contains(PASS));
        assert!(!json.contains(&hex::encode(key)));
        let back: Keyring = serde_json::from_str(&json).unwrap();
        assert_eq!(unwrap_key(&back, PASS).unwrap(), key);
    }

    #[test]
    fn recovery_key_round_trip_and_forgiving_input() {
        let key: [u8; KEY_LEN] = std::array::from_fn(|i| (i as u8).wrapping_mul(7).wrapping_add(3));
        let text = encode_recovery_key(&key);
        assert!(text.starts_with("CBRK1-"));
        assert_eq!(decode_recovery_key(&text).unwrap(), key);
        assert_eq!(decode_recovery_key(&text.to_lowercase().replace('-', " ")).unwrap(), key);
        assert_eq!(decode_recovery_key(&format!("  {text}\n")).unwrap(), key);
    }

    #[test]
    fn recovery_key_typos_are_caught() {
        let key = [9u8; KEY_LEN];
        let text = encode_recovery_key(&key);
        let mut chars: Vec<char> = text.chars().collect();
        let i = chars.len() - 3;
        chars[i] = if chars[i] == 'A' { 'B' } else { 'A' };
        assert!(decode_recovery_key(&chars.into_iter().collect::<String>()).is_err());
        assert!(decode_recovery_key("CBRK1-ABCDE").is_err());
        assert!(decode_recovery_key("").is_err());
        assert!(decode_recovery_key(&text.replacen("CBRK1", "XXXX1", 1)).is_err());
        assert!(decode_recovery_key(&format!("{text}A")).is_err());
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct KeyringFixture {
        passphrase: String,
        vault_key_hex: String,
        salt_hex: String,
        nonce_hex: String,
        keyring: Keyring,
        recovery_key: String,
    }

    fn fixture_inputs() -> ([u8; KEY_LEN], [u8; SALT_LEN], [u8; NONCE_LEN]) {
        (
            std::array::from_fn(|i| (i as u8).wrapping_mul(3).wrapping_add(0x40)),
            std::array::from_fn(|i| (i as u8).wrapping_add(0x21)),
            std::array::from_fn(|i| (i as u8).wrapping_add(0xC0)),
        )
    }

    /// Regenerates the `keyring` section of tests/fixtures/crypto-interop.json.
    /// Run: cargo test vault_keyring::tests::emit_keyring_vectors_json -- --nocapture
    #[test]
    fn emit_keyring_vectors_json() {
        let (key, salt, nonce) = fixture_inputs();
        let keyring = wrap_key_with(PASS, &key, salt, nonce).unwrap();
        let doc = serde_json::json!({
            "passphrase": PASS,
            "vaultKeyHex": hex::encode(key),
            "saltHex": hex::encode(salt),
            "nonceHex": hex::encode(nonce),
            "keyring": keyring,
            "recoveryKey": encode_recovery_key(&key),
        });
        println!("{}", serde_json::to_string_pretty(&doc).unwrap());
    }

    #[test]
    fn rust_matches_committed_keyring_fixture() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/crypto-interop.json");
        let text = std::fs::read_to_string(&path).unwrap();
        let root: serde_json::Value = serde_json::from_str(&text).unwrap();
        let fixture: KeyringFixture = serde_json::from_value(root["keyring"].clone()).expect("keyring fixture");
        let key: [u8; KEY_LEN] = hex::decode(&fixture.vault_key_hex).unwrap().try_into().unwrap();
        let salt: [u8; SALT_LEN] = hex::decode(&fixture.salt_hex).unwrap().try_into().unwrap();
        let nonce: [u8; NONCE_LEN] = hex::decode(&fixture.nonce_hex).unwrap().try_into().unwrap();

        assert_eq!(unwrap_key(&fixture.keyring, &fixture.passphrase).unwrap(), key);
        let rebuilt = wrap_key_with(&fixture.passphrase, &key, salt, nonce).unwrap();
        assert_eq!(rebuilt.wrapped_key.ciphertext, fixture.keyring.wrapped_key.ciphertext);
        assert_eq!(rebuilt.key_fingerprint, fixture.keyring.key_fingerprint);
        assert_eq!(encode_recovery_key(&key), fixture.recovery_key);
        assert_eq!(decode_recovery_key(&fixture.recovery_key).unwrap(), key);
    }
}
