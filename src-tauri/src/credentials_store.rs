//! Cloud provider credentials in the OS keychain (macOS Keychain, Windows Credential Manager, etc.).
//!
//! Layout:
//! - `cloudbreak.provider.index` — JSON array of account ids
//! - `cloudbreak.provider.{accountId}` — JSON `ProviderCredentials` blob

use crate::blocking;
use keyring::{Entry, Error as KeyringError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Mutex;

const SERVICE: &str = "com.cloudbreak.files";
const INDEX_ACCOUNT: &str = "cloudbreak.provider.index";

/// Keychain calls can block (unlock prompts, slow secret services), so the commands run on the blocking
/// pool. That lets two of them overlap, so this serializes the read-modify-write cycles on the index.
static KEYCHAIN_LOCK: Mutex<()> = Mutex::new(());

fn keychain_guard() -> std::sync::MutexGuard<'static, ()> {
    KEYCHAIN_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn entry(account: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, account).map_err(map_err)
}

fn map_err(err: KeyringError) -> String {
    match err {
        KeyringError::NoEntry => "No credential entry".into(),
        KeyringError::Ambiguous(_) => "Ambiguous credential entry".into(),
        other => format!("Keychain error: {other}"),
    }
}

fn read_secret(account: &str) -> Result<Option<String>, String> {
    match entry(account)?.get_password() {
        Ok(s) => Ok(Some(s)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(e) => Err(map_err(e)),
    }
}

fn write_secret(account: &str, value: &str) -> Result<(), String> {
    entry(account)?
        .set_password(value)
        .map_err(map_err)
}

fn delete_secret(account: &str) -> Result<(), String> {
    match entry(account)?.delete_credential() {
        Ok(()) => Ok(()),
        Err(KeyringError::NoEntry) => Ok(()),
        Err(e) => Err(map_err(e)),
    }
}

fn cred_account(account_id: &str) -> String {
    format!("cloudbreak.provider.{account_id}")
}

fn load_index() -> Result<Vec<String>, String> {
    match read_secret(INDEX_ACCOUNT)? {
        None => Ok(Vec::new()),
        Some(raw) => serde_json::from_str(&raw).map_err(|e| format!("Corrupt credential index: {e}")),
    }
}

fn save_index(ids: &[String]) -> Result<(), String> {
    let raw = serde_json::to_string(ids).map_err(|e| e.to_string())?;
    write_secret(INDEX_ACCOUNT, &raw)
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// Same shape as the TypeScript `ProviderCredentials` type (camelCase).
///
/// OAuth accounts keep their access and refresh tokens here only. `redacted()` is what JS sees.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCredentials {
    pub account_id: String,
    pub provider: String,
    /// `oauth` (refresh token held here), `token` (pasted bearer token) or `password` (Nextcloud app password).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    /// Unix seconds at which `access_token` stops being valid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// Set when refreshing failed for good (revoked or expired grant). The user must sign in again.
    #[serde(default)]
    pub needs_reconnect: bool,
    /// Only set on the redacted copy sent to the webview.
    #[serde(default, skip_serializing_if = "is_false")]
    pub has_secret: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    pub updated_at: String,
}

impl ProviderCredentials {
    /// The copy handed to the webview: no access token, refresh token or password.
    /// `has_secret` says whether the keychain holds one, without revealing it.
    pub fn redacted(&self) -> ProviderCredentials {
        let mut out = self.clone();
        out.access_token = None;
        out.refresh_token = None;
        out.password = None;
        out.has_secret = self.holds_secret();
        out
    }

    pub fn holds_secret(&self) -> bool {
        self.access_token.is_some() || self.refresh_token.is_some() || self.password.is_some()
    }

    /// Combine what the webview saved with what is already stored.
    ///
    /// The webview never holds secrets for saved accounts, so a save that carries none keeps
    /// the stored ones (same provider only). A save with a fresh secret replaces them all.
    pub fn merged_with_existing(mut self, existing: Option<&ProviderCredentials>) -> ProviderCredentials {
        let Some(old) = existing.filter(|old| old.provider == self.provider) else {
            return self;
        };
        let fresh_secret = self.access_token.is_some() || self.password.is_some() || self.refresh_token.is_some();
        if fresh_secret {
            if self.refresh_token.is_none() {
                self.expires_at = None;
                self.client_id = None;
            }
            self.needs_reconnect = false;
            return self;
        }
        self.access_token = old.access_token.clone();
        self.refresh_token = old.refresh_token.clone();
        self.expires_at = old.expires_at;
        self.password = old.password.clone();
        if self.client_id.is_none() {
            self.client_id = old.client_id.clone();
        }
        if self.auth_kind.is_none() {
            self.auth_kind = old.auth_kind.clone();
        }
        self.needs_reconnect = old.needs_reconnect;
        self
    }
}

/// Load full credentials (with secrets). Rust-side only; blocks on the keychain.
pub(crate) fn load_credentials(account_id: &str) -> Result<Option<ProviderCredentials>, String> {
    match read_secret(&cred_account(account_id))? {
        None => Ok(None),
        Some(raw) => {
            let creds: ProviderCredentials =
                serde_json::from_str(&raw).map_err(|e| format!("Corrupt credentials: {e}"))?;
            Ok(Some(creds))
        }
    }
}

/// Store full credentials (with secrets). Rust-side only; blocks on the keychain.
pub(crate) fn store_credentials(creds: &ProviderCredentials) -> Result<(), String> {
    let _guard = keychain_guard();
    if creds.account_id.trim().is_empty() {
        return Err("accountId is required".into());
    }
    // Reject unexpected large blobs (tokens shouldn't be megabytes).
    let raw = serde_json::to_string(creds).map_err(|e| e.to_string())?;
    if raw.len() > 64 * 1024 {
        return Err("Credential payload is too large for the keychain".into());
    }
    write_secret(&cred_account(&creds.account_id), &raw)?;
    let mut ids = load_index()?;
    if !ids.iter().any(|id| id == &creds.account_id) {
        ids.push(creds.account_id.clone());
        save_index(&ids)?;
    }
    Ok(())
}

pub(crate) fn credentials_list_blocking() -> Result<Vec<ProviderCredentials>, String> {
    let _guard = keychain_guard();
    let ids = load_index()?;
    let mut out = Vec::with_capacity(ids.len());
    let mut alive = Vec::new();
    for id in ids {
        match read_secret(&cred_account(&id))? {
            Some(raw) => {
                let creds: ProviderCredentials =
                    serde_json::from_str(&raw).map_err(|e| format!("Corrupt credentials for {id}: {e}"))?;
                alive.push(id);
                out.push(creds);
            }
            None => {
                // Stale index entry — dropped when we rewrite the index below.
            }
        }
    }
    if alive.len() != load_index()?.len() {
        let _ = save_index(&alive);
    }
    Ok(out)
}

fn credentials_get_blocking(account_id: String) -> Result<Option<ProviderCredentials>, String> {
    Ok(load_credentials(&account_id)?.map(|creds| creds.redacted()))
}

fn credentials_save_blocking(creds: ProviderCredentials) -> Result<(), String> {
    let existing = load_credentials(&creds.account_id).ok().flatten();
    let mut next = creds.merged_with_existing(existing.as_ref());
    next.has_secret = false;
    store_credentials(&next)
}

fn credentials_remove_blocking(account_id: String) -> Result<(), String> {
    let _guard = keychain_guard();
    delete_secret(&cred_account(&account_id))?;
    let ids: Vec<String> = load_index()?
        .into_iter()
        .filter(|id| id != &account_id)
        .collect();
    save_index(&ids)?;
    Ok(())
}

fn credentials_has_blocking(account_id: String) -> Result<bool, String> {
    Ok(read_secret(&cred_account(&account_id))?.is_some())
}

/// Probe whether the OS keychain is usable (used by the frontend to choose backends).
fn credentials_keychain_available_blocking() -> bool {
    // Writing and deleting a throwaway probe is the most reliable check across platforms.
    let probe = "cloudbreak.provider.__probe__";
    match write_secret(probe, "ok") {
        Ok(()) => {
            let _ = delete_secret(probe);
            true
        }
        Err(_) => false,
    }
}

/// Import a JSON map (legacy localStorage dump) into the keychain. Returns how many were saved.
fn credentials_import_map_blocking(map: Value) -> Result<u32, String> {
    let obj = map
        .as_object()
        .ok_or_else(|| "Expected a JSON object of credentials".to_string())?;
    let mut count = 0u32;
    for (_key, value) in obj {
        let creds: ProviderCredentials = serde_json::from_value(value.clone())
            .map_err(|e| format!("Invalid credential entry: {e}"))?;
        credentials_save_blocking(creds)?;
        count += 1;
    }
    Ok(count)
}

#[tauri::command]
pub async fn credentials_list() -> Result<Vec<ProviderCredentials>, String> {
    blocking::run(|| Ok(credentials_list_blocking()?.iter().map(ProviderCredentials::redacted).collect())).await
}

#[tauri::command]
pub async fn credentials_get(account_id: String) -> Result<Option<ProviderCredentials>, String> {
    blocking::run(move || credentials_get_blocking(account_id)).await
}

#[tauri::command]
pub async fn credentials_save(creds: ProviderCredentials) -> Result<(), String> {
    blocking::run(move || credentials_save_blocking(creds)).await
}

#[tauri::command]
pub async fn credentials_remove(account_id: String) -> Result<(), String> {
    blocking::run(move || credentials_remove_blocking(account_id)).await
}

#[tauri::command]
pub async fn credentials_has(account_id: String) -> Result<bool, String> {
    blocking::run(move || credentials_has_blocking(account_id)).await
}

#[tauri::command]
pub async fn credentials_keychain_available() -> Result<bool, String> {
    blocking::run_infallible(credentials_keychain_available_blocking).await
}

#[tauri::command]
pub async fn credentials_import_map(map: Value) -> Result<u32, String> {
    blocking::run(move || credentials_import_map_blocking(map)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn oauth_creds() -> ProviderCredentials {
        ProviderCredentials {
            account_id: "gdrive".into(),
            provider: "Google Drive".into(),
            auth_kind: Some("oauth".into()),
            access_token: Some("at".into()),
            refresh_token: Some("rt".into()),
            expires_at: Some(1_000),
            client_id: Some("cid".into()),
            needs_reconnect: false,
            has_secret: false,
            username: None,
            password: None,
            endpoint: Some("https://www.googleapis.com/drive/v3".into()),
            updated_at: "2026-01-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn redacted_copy_has_no_secrets() {
        let red = oauth_creds().redacted();
        assert!(red.access_token.is_none() && red.refresh_token.is_none() && red.password.is_none());
        assert!(red.has_secret);
        let json = serde_json::to_string(&red).unwrap();
        assert!(!json.contains("\"at\"") && !json.contains("\"rt\""));
        assert!(json.contains("\"hasSecret\":true"));
    }

    #[test]
    fn save_without_secret_keeps_stored_tokens() {
        let old = oauth_creds();
        let mut incoming = old.redacted();
        incoming.endpoint = Some("https://example.invalid".into());
        let merged = incoming.merged_with_existing(Some(&old));
        assert_eq!(merged.refresh_token.as_deref(), Some("rt"));
        assert_eq!(merged.access_token.as_deref(), Some("at"));
        assert_eq!(merged.expires_at, Some(1_000));
        assert_eq!(merged.endpoint.as_deref(), Some("https://example.invalid"));
    }

    #[test]
    fn save_with_fresh_secret_replaces_oauth_state() {
        let old = oauth_creds();
        let mut incoming = old.redacted();
        incoming.auth_kind = Some("token".into());
        incoming.access_token = Some("pasted".into());
        let merged = incoming.merged_with_existing(Some(&old));
        assert_eq!(merged.access_token.as_deref(), Some("pasted"));
        assert!(merged.refresh_token.is_none());
        assert!(merged.expires_at.is_none());
    }

    #[test]
    fn secrets_are_not_carried_across_providers() {
        let old = oauth_creds();
        let mut incoming = old.redacted();
        incoming.provider = "Dropbox".into();
        let merged = incoming.merged_with_existing(Some(&old));
        assert!(merged.refresh_token.is_none() && merged.access_token.is_none());
    }

    #[test]
    fn old_entries_without_new_fields_still_load() {
        let raw = r#"{"accountId":"gdrive","provider":"Google Drive","accessToken":"t","updatedAt":"x"}"#;
        let creds: ProviderCredentials = serde_json::from_str(raw).unwrap();
        assert!(creds.auth_kind.is_none() && !creds.needs_reconnect);
    }
}
