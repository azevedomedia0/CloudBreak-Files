//! Saves the vault to disk as `vault.json`. It holds salted or wrapped data only, never the passphrase or a plain key.
//!
//! Two shapes are read:
//! - **Legacy** (flat `iterations`, `salt`, `hash`): a passphrase verifier. The file key is derived from
//!   the passphrase and this salt, so losing the file loses the key.
//! - **Keyring** (`version: 2`): a random vault key wrapped by the passphrase (see `keyring.rs`).
//!   The passphrase can change without re-encrypting files, and the recovery key can rebuild the file.
//!
//! A legacy vault keeps working unchanged: its file key is exactly what it was. It becomes a keyring
//! vault the first time the passphrase is changed or recovered, and keeps the same file key.
use crate::crypto::{
    self, CryptoError, PassphraseVerifier, KEY_LEN,
};
use crate::vault_keyring::{self, Keyring};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const VAULT_FILE: &str = "vault.json";

const CORRUPT: &str = "Vault file is corrupted. If you saved a recovery key, use \"Recover vault\" on the unlock screen. \
A copy of the previous file may be next to it as vault.json.bak.";

#[derive(Debug, Clone)]
pub enum VaultFile {
    Legacy(PassphraseVerifier),
    Keyring(Keyring),
}

fn parse(text: &str) -> Result<VaultFile, String> {
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| CORRUPT.to_string())?;
    if value.get("version").is_some() {
        let keyring: Keyring = serde_json::from_value(value).map_err(|_| CORRUPT.to_string())?;
        if keyring.version != vault_keyring::KEYRING_VERSION {
            return Err("This vault was made by a newer version of the app. Update the app to open it.".into());
        }
        Ok(VaultFile::Keyring(keyring))
    } else {
        serde_json::from_value(value).map(VaultFile::Legacy).map_err(|_| CORRUPT.to_string())
    }
}

/// Returns `Ok(None)` when no vault file exists yet. A corrupt file is an error, so it is never silently replaced.
pub fn load(path: &Path) -> Result<Option<VaultFile>, String> {
    match fs::read_to_string(path) {
        Ok(text) => parse(&text).map(Some),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Could not read the vault file: {e}")),
    }
}

/// Writes to a temp file first, then renames, so a crash cannot leave a half-written file.
/// The file it replaces is kept as `vault.json.bak`.
pub fn save(path: &Path, vault: &VaultFile) -> Result<(), String> {
    let json = match vault {
        VaultFile::Legacy(verifier) => serde_json::to_string_pretty(verifier),
        VaultFile::Keyring(keyring) => serde_json::to_string_pretty(keyring),
    }
    .map_err(|e| e.to_string())?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("Could not create the vault folder: {e}"))?;
    }
    if path.exists() {
        fs::copy(path, path.with_extension("json.bak"))
            .map_err(|e| format!("Could not back up the vault file: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let write = || -> std::io::Result<()> {
        let mut file = fs::File::create(&tmp)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(json.as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, path)
    };
    write().map_err(|e| format!("Could not save the vault file: {e}"))
}

fn crypto_message(e: CryptoError) -> String {
    match e {
        CryptoError::DecryptionFailure => "Incorrect passphrase".into(),
        CryptoError::InvalidStream | CryptoError::HexError(_) => CORRUPT.into(),
        other => other.to_string(),
    }
}

/// A brand new vault: random vault key wrapped under the passphrase.
pub fn create(passphrase: &str) -> Result<(VaultFile, [u8; KEY_LEN]), String> {
    let (keyring, key) = vault_keyring::create_keyring(passphrase).map_err(crypto_message)?;
    Ok((VaultFile::Keyring(keyring), key))
}

/// Check the passphrase and return the file-encryption key.
pub fn unlock(vault: &VaultFile, passphrase: &str) -> Result<[u8; KEY_LEN], String> {
    crypto::validate_passphrase(passphrase).map_err(|e| e.to_string())?;
    match vault {
        VaultFile::Legacy(verifier) => {
            if !crypto::verify_passphrase(verifier, passphrase) {
                return Err("Incorrect passphrase".into());
            }
            Ok(crypto::derive_session_key(passphrase, verifier.salt(), verifier.iterations()))
        }
        VaultFile::Keyring(keyring) => vault_keyring::unwrap_key(keyring, passphrase).map_err(crypto_message),
    }
}

/// Re-wrap the same file key under a new passphrase. Files stay readable and nothing is re-encrypted.
pub fn change_passphrase(
    vault: &VaultFile,
    old_passphrase: &str,
    new_passphrase: &str,
) -> Result<VaultFile, String> {
    let key = unlock(vault, old_passphrase)?;
    vault_keyring::wrap_key(new_passphrase, &key)
        .map(VaultFile::Keyring)
        .map_err(crypto_message)
}

/// Rebuild vault access from the recovery key and set a new passphrase.
///
/// Works when `vault.json` is missing, corrupt or the passphrase is forgotten. If the existing file is a
/// keyring for a different key, nothing is changed. Any other existing file is copied aside first.
pub fn recover(
    path: &Path,
    recovery_key: &str,
    new_passphrase: &str,
) -> Result<(VaultFile, [u8; KEY_LEN]), String> {
    crypto::validate_passphrase(new_passphrase).map_err(|e| e.to_string())?;
    let key = vault_keyring::decode_recovery_key(recovery_key).map_err(crypto_message)?;

    match fs::read_to_string(path) {
        Ok(text) => {
            if let Ok(VaultFile::Keyring(existing)) = parse(&text) {
                if existing.key_fingerprint != crypto::compute_key_fingerprint(&key) {
                    return Err("This recovery key does not belong to this vault.".into());
                }
            }
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let aside: PathBuf = path.with_file_name(format!("vault.replaced-{stamp}.json"));
            fs::copy(path, &aside).map_err(|e| format!("Could not keep a copy of the old vault file: {e}"))?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("Could not read the vault file: {e}")),
    }

    let keyring = vault_keyring::wrap_key(new_passphrase, &key).map_err(crypto_message)?;
    let vault = VaultFile::Keyring(keyring);
    save(path, &vault)?;
    Ok((vault, key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::create_verifier;

    const PASS: &str = "correct horse battery";
    const NEW_PASS: &str = "a brand new passphrase";

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("aether-vault-test-{}-{name}", uuid::Uuid::new_v4())).join(VAULT_FILE)
    }

    fn cleanup(path: &Path) {
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn missing_file_is_none() {
        assert!(load(&temp_path("missing")).unwrap().is_none());
    }

    #[test]
    fn legacy_file_save_then_load_keeps_the_same_file_key() {
        let path = temp_path("legacy");
        let v = create_verifier(PASS).unwrap();
        let original_key = crypto::derive_session_key(PASS, v.salt(), v.iterations());
        save(&path, &VaultFile::Legacy(v)).unwrap();
        let loaded = load(&path).unwrap().unwrap();
        assert!(matches!(loaded, VaultFile::Legacy(_)));
        assert_eq!(unlock(&loaded, PASS).unwrap(), original_key);
        assert_eq!(unlock(&loaded, "wrong passphrase").unwrap_err(), "Incorrect passphrase");
        cleanup(&path);
    }

    #[test]
    fn existing_flat_vault_json_text_still_parses() {
        let v = create_verifier(PASS).unwrap();
        let text = serde_json::to_string_pretty(&v).unwrap();
        assert!(text.contains("\"iterations\"") && !text.contains("version"));
        assert!(matches!(parse(&text).unwrap(), VaultFile::Legacy(_)));
    }

    #[test]
    fn keyring_vault_save_load_unlock() {
        let path = temp_path("keyring");
        let (vault, key) = create(PASS).unwrap();
        save(&path, &vault).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains(PASS) && !text.contains(&hex::encode(key)));
        let loaded = load(&path).unwrap().unwrap();
        assert_eq!(unlock(&loaded, PASS).unwrap(), key);
        assert!(unlock(&loaded, "wrong passphrase").is_err());
        cleanup(&path);
    }

    #[test]
    fn corrupt_file_is_an_error() {
        let path = temp_path("corrupt");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        for bad in ["not json", "{}", r#"{"version":2}"#, r#"{"iterations":1,"salt":"00","hash":"00"}"#] {
            fs::write(&path, bad).unwrap();
            assert!(load(&path).is_err(), "{bad} should be an error");
        }
        cleanup(&path);
    }

    #[test]
    fn newer_version_is_refused_not_replaced() {
        let (vault, _) = create(PASS).unwrap();
        let VaultFile::Keyring(mut k) = vault else { unreachable!() };
        k.version = 99;
        let text = serde_json::to_string(&k).unwrap();
        assert!(parse(&text).unwrap_err().contains("newer version"));
    }

    #[test]
    fn change_passphrase_on_a_legacy_vault_keeps_old_files_readable() {
        let path = temp_path("change-legacy");
        let v = create_verifier(PASS).unwrap();
        let old_key = crypto::derive_session_key(PASS, v.salt(), v.iterations());
        let encrypted = crypto::encrypt_with_key(b"old file", &old_key).unwrap();

        let changed = change_passphrase(&VaultFile::Legacy(v), PASS, NEW_PASS).unwrap();
        save(&path, &changed).unwrap();
        let loaded = load(&path).unwrap().unwrap();
        let key = unlock(&loaded, NEW_PASS).unwrap();
        assert_eq!(key, old_key);
        assert_eq!(crypto::decrypt_with_key(&encrypted, &key).unwrap(), b"old file");
        assert!(unlock(&loaded, PASS).is_err());
        cleanup(&path);
    }

    #[test]
    fn change_passphrase_rejects_wrong_old_and_weak_new() {
        let (vault, _) = create(PASS).unwrap();
        assert_eq!(change_passphrase(&vault, "wrong passphrase", NEW_PASS).unwrap_err(), "Incorrect passphrase");
        assert!(change_passphrase(&vault, PASS, "short").is_err());
    }

    #[test]
    fn save_keeps_the_previous_file_as_a_backup() {
        let path = temp_path("bak");
        let (first, _) = create(PASS).unwrap();
        save(&path, &first).unwrap();
        let first_text = fs::read_to_string(&path).unwrap();
        let second = change_passphrase(&first, PASS, NEW_PASS).unwrap();
        save(&path, &second).unwrap();
        assert_eq!(fs::read_to_string(path.with_extension("json.bak")).unwrap(), first_text);
        cleanup(&path);
    }

    #[test]
    fn recover_after_vault_json_is_lost() {
        let path = temp_path("recover-lost");
        let (vault, key) = create(PASS).unwrap();
        save(&path, &vault).unwrap();
        let encrypted = crypto::encrypt_with_key(b"my file", &key).unwrap();
        let recovery = vault_keyring::encode_recovery_key(&key);

        fs::remove_file(&path).unwrap();
        fs::remove_file(path.with_extension("json.bak")).ok();
        assert!(load(&path).unwrap().is_none());

        let (recovered, new_key) = recover(&path, &recovery, NEW_PASS).unwrap();
        assert_eq!(new_key, key);
        assert_eq!(crypto::decrypt_with_key(&encrypted, &new_key).unwrap(), b"my file");
        let loaded = load(&path).unwrap().unwrap();
        assert_eq!(unlock(&loaded, NEW_PASS).unwrap(), key);
        assert_eq!(unlock(&recovered, NEW_PASS).unwrap(), key);
        cleanup(&path);
    }

    #[test]
    fn recover_a_legacy_vault_with_a_forgotten_passphrase_keeps_old_files_readable() {
        let path = temp_path("recover-legacy");
        let v = create_verifier(PASS).unwrap();
        let legacy_key = crypto::derive_session_key(PASS, v.salt(), v.iterations());
        let encrypted = crypto::encrypt_with_key(b"legacy file", &legacy_key).unwrap();
        save(&path, &VaultFile::Legacy(v)).unwrap();
        let recovery = vault_keyring::encode_recovery_key(&legacy_key);

        let (_, key) = recover(&path, &recovery, NEW_PASS).unwrap();
        assert_eq!(crypto::decrypt_with_key(&encrypted, &key).unwrap(), b"legacy file");
        let copies = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().starts_with("vault.replaced-"))
            .count();
        assert_eq!(copies, 1, "the old legacy file must be kept aside");
        cleanup(&path);
    }

    #[test]
    fn recover_replaces_a_corrupt_file_but_keeps_a_copy() {
        let path = temp_path("recover-corrupt");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "garbage").unwrap();
        assert!(load(&path).is_err());
        let recovery = vault_keyring::encode_recovery_key(&[5u8; KEY_LEN]);
        recover(&path, &recovery, NEW_PASS).unwrap();
        assert!(load(&path).unwrap().is_some());
        let kept = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .any(|e| fs::read_to_string(e.unwrap().path()).map(|t| t == "garbage").unwrap_or(false));
        assert!(kept, "the corrupt file must be kept aside");
        cleanup(&path);
    }

    #[test]
    fn recover_with_a_key_from_another_vault_changes_nothing() {
        let path = temp_path("recover-mismatch");
        let (vault, key) = create(PASS).unwrap();
        save(&path, &vault).unwrap();
        let before = fs::read_to_string(&path).unwrap();
        let other = vault_keyring::encode_recovery_key(&[1u8; KEY_LEN]);
        assert!(recover(&path, &other, NEW_PASS).unwrap_err().contains("does not belong"));
        assert_eq!(fs::read_to_string(&path).unwrap(), before);
        // The right key still works when the passphrase is forgotten.
        let (_, k) = recover(&path, &vault_keyring::encode_recovery_key(&key), NEW_PASS).unwrap();
        assert_eq!(k, key);
        cleanup(&path);
    }

    #[test]
    fn recover_rejects_a_mistyped_key_and_a_weak_passphrase() {
        let path = temp_path("recover-bad-input");
        assert!(recover(&path, "CBRK1-AAAAA-AAAAA", NEW_PASS).is_err());
        let recovery = vault_keyring::encode_recovery_key(&[2u8; KEY_LEN]);
        assert!(recover(&path, &recovery, "short").is_err());
        assert!(load(&path).unwrap().is_none());
    }
}
