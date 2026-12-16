use crate::blocking;
use crate::jobs::{emit_progress, Jobs, PercentSteps};
use crate::crypto::{
    self, EncryptedAsset, StreamEncryptResult, KEY_LEN, MAX_SESSION_BYTES,
};
use crate::local_fs::{self, LocalRoots};
use std::path::Path;
use crate::media::{
    self, FfmpegStatus, MediaProcessResult, PhotoRenderRequest, PhotoRenderResult, VideoTrimRequest,
};
use crate::storage::{CloudAccount, StorageManager, StorageStats};
use crate::vault_keyring;
use crate::vault_store;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, MutexGuard};
use tauri::{AppHandle, Manager, State};
use zeroize::{Zeroize, Zeroizing};

/// Vault state. `vault.json` in the app data folder is read at each unlock. The first unlock ever creates the vault.
/// After unlock, the file-encryption key stays in Rust memory (it only leaves it as the recovery key, on request).
#[derive(Default)]
pub struct VaultState {
    pub unlocked: bool,
    session_key: Option<[u8; KEY_LEN]>,
}

impl VaultState {
    fn clear_session(&mut self) {
        if let Some(ref mut key) = self.session_key {
            key.zeroize();
        }
        self.session_key = None;
        self.unlocked = false;
    }

    fn set_session(&mut self, key: [u8; KEY_LEN]) {
        if let Some(ref mut old) = self.session_key {
            old.zeroize();
        }
        self.session_key = Some(key);
        self.unlocked = true;
    }
}

pub struct AppState {
    pub storage: Mutex<StorageManager>,
    pub vault: Mutex<VaultState>,
}

/// Recover the data if another thread panicked while it held the lock.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Copy the session key out so the vault lock is released before any slow work starts.
/// A long encrypt must not block `lock_sovereign_vault` or `check_vault_status`, which run on the UI thread.
fn session_key(app: &AppHandle, locked_message: &str) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    let state = app.state::<AppState>();
    let vault = lock(&state.vault);
    vault
        .session_key
        .map(Zeroizing::new)
        .ok_or_else(|| locked_message.to_string())
}

/// Serializes unlocks so two first-time unlocks cannot each create a different verifier.
/// Held only inside blocking threads, never across an await.
static UNLOCK_GATE: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
pub struct EncryptRequest {
    pub plaintext: String,
    pub passphrase: String,
}

#[derive(Serialize, Deserialize)]
pub struct DecryptRequest {
    pub ciphertext: String,
    pub nonce: String,
    pub salt: String,
    pub passphrase: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEncryptRequest {
    pub plaintext_base64: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDecryptRequest {
    pub ciphertext: String,
    pub nonce: String,
    pub salt: String,
}

#[tauri::command]
pub async fn encrypt_data(req: EncryptRequest) -> Result<EncryptedAsset, String> {
    blocking::run(move || {
        crypto::encrypt_bytes(req.plaintext.as_bytes(), &req.passphrase).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn decrypt_data(req: DecryptRequest) -> Result<String, String> {
    blocking::run(move || decrypt_data_blocking(req)).await
}

fn decrypt_data_blocking(req: DecryptRequest) -> Result<String, String> {
    let asset = EncryptedAsset {
        ciphertext: req.ciphertext,
        nonce: req.nonce,
        salt: req.salt,
        key_fingerprint: String::new(),
        sha256_checksum: String::new(),
    };
    let bytes = crypto::decrypt_bytes(&asset, &req.passphrase).map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|_| "Decrypted data is not valid UTF-8".to_string())
}

#[tauri::command]
pub async fn encrypt_session_data(
    req: SessionEncryptRequest,
    app: AppHandle,
) -> Result<EncryptedAsset, String> {
    blocking::run(move || {
        let key = session_key(&app, "Vault is locked — unlock to encrypt files")?;
        let data = B64
            .decode(req.plaintext_base64.as_bytes())
            .map_err(|_| "Invalid base64 plaintext".to_string())?;
        if data.len() > MAX_SESSION_BYTES {
            return Err(format!(
                "File is too large to encrypt in-session (max {} MB)",
                MAX_SESSION_BYTES / (1024 * 1024)
            ));
        }
        crypto::encrypt_with_key(&data, &key).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn decrypt_session_data(
    req: SessionDecryptRequest,
    app: AppHandle,
) -> Result<String, String> {
    blocking::run(move || {
        let key = session_key(&app, "Vault is locked — unlock to decrypt files")?;
        let asset = EncryptedAsset {
            ciphertext: req.ciphertext,
            nonce: req.nonce,
            salt: req.salt,
            key_fingerprint: String::new(),
            sha256_checksum: String::new(),
        };
        let plain = crypto::decrypt_with_key(&asset, &key).map_err(|e| e.to_string())?;
        Ok(B64.encode(plain))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEncryptFileRequest {
    pub path: String,
    /// Optional output path; default is `<path>.cbenc` beside the source.
    pub output_path: Option<String>,
    /// Lets the web view show progress (`job-progress` events) and cancel with `job_cancel`.
    #[serde(default)]
    pub job_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDecryptFileRequest {
    pub path: String,
    pub output_path: String,
}

/// Stream-encrypt a local file with the vault session key (no 32 MB / base64 IPC limit).
#[tauri::command]
pub async fn encrypt_session_file(
    req: SessionEncryptFileRequest,
    app: AppHandle,
) -> Result<StreamEncryptResult, String> {
    blocking::run(move || {
        let key = session_key(&app, "Vault is locked — unlock to encrypt files")?;
        let rootsnap = local_fs::snapshot(&app.state::<LocalRoots>());
        let src = local_fs::resolve_in_roots(&rootsnap, Path::new(&req.path))?;
        let dst = if let Some(out) = req.output_path.filter(|p| !p.is_empty()) {
            local_fs::resolve_in_roots(&rootsnap, Path::new(&out))?
        } else {
            let name = format!(
                "{}.cbenc",
                src.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("file")
            );
            local_fs::resolve_in_roots(&rootsnap, &src.with_file_name(name))?
        };
        let jobs = app.state::<Jobs>();
        let Some(job_id) = req.job_id.as_deref() else {
            return crypto::encrypt_file_stream(&src, &dst, &key).map_err(|e| e.to_string());
        };
        let guard = jobs.start(job_id);
        let mut steps = PercentSteps::new();
        crypto::encrypt_file_stream_progress(&src, &dst, &key, &mut |done, total| {
            if total > 0 {
                if let Some(percent) = steps.step(done as f64 * 100.0 / total as f64) {
                    emit_progress(&app, job_id, percent);
                }
            }
            !guard.is_cancelled()
        })
        .map_err(|e| e.to_string())
    })
    .await
}

/// Stream-decrypt a CBSTRM02 (or legacy CBSTRM01) vault file to an allowed local path.
/// Output is written atomically: a failed decrypt leaves no plaintext on disk.
#[tauri::command]
pub async fn decrypt_session_file(
    req: SessionDecryptFileRequest,
    app: AppHandle,
) -> Result<StreamEncryptResult, String> {
    blocking::run(move || {
        let key = session_key(&app, "Vault is locked — unlock to decrypt files")?;
        let rootsnap = local_fs::snapshot(&app.state::<LocalRoots>());
        let src = local_fs::resolve_in_roots(&rootsnap, Path::new(&req.path))?;
        let dst = local_fs::resolve_in_roots(&rootsnap, Path::new(&req.output_path))?;
        let (size, hash) = crypto::decrypt_file_stream(&src, &dst, &key).map_err(|e| e.to_string())?;
        Ok(StreamEncryptResult {
            output_path: dst.to_string_lossy().into_owned(),
            salt: String::new(),
            key_fingerprint: crypto::compute_key_fingerprint(&*key),
            sha256_checksum: hash,
            size_bytes: size,
            chunk_count: 0,
            algorithm: "AES-256-GCM-STREAM".into(),
        })
    })
    .await
}

#[tauri::command]
pub async fn compute_sha256_checksum(content: String) -> Result<String, String> {
    blocking::run_infallible(move || crypto::compute_sha256(content.as_bytes())).await
}

#[tauri::command]
pub fn get_storage_overview(state: State<'_, AppState>) -> StorageStats {
    let storage = lock(&state.storage);
    storage.get_stats()
}

#[tauri::command]
pub fn list_cloud_accounts(state: State<'_, AppState>) -> Vec<CloudAccount> {
    let storage = lock(&state.storage);
    storage.accounts.clone()
}

fn vault_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(vault_store::VAULT_FILE))
        .map_err(|e| format!("Could not find the app data folder: {e}"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockOutcome {
    /// True when this unlock created a new vault.
    pub created: bool,
    /// Only set when `created`. Show it once so the user can save it.
    pub recovery_key: Option<String>,
}

#[tauri::command]
pub async fn unlock_sovereign_vault(passphrase: String, app: AppHandle) -> Result<UnlockOutcome, String> {
    blocking::run(move || unlock_blocking(&app, passphrase)).await
}

fn unlock_blocking(app: &AppHandle, passphrase: String) -> Result<UnlockOutcome, String> {
    let path = vault_file(app)?;
    unlock_with(&app.state::<AppState>(), &path, &passphrase)
}

/// PBKDF2 runs take noticeable time, so the vault lock is only taken briefly after them, never during.
/// The gate makes two first unlocks at once agree on one vault instead of each creating its own.
fn unlock_with(state: &AppState, path: &std::path::Path, passphrase: &str) -> Result<UnlockOutcome, String> {
    crypto::validate_passphrase(passphrase).map_err(|e| e.to_string())?;
    let _gate = UNLOCK_GATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

    match vault_store::load(path)? {
        Some(file) => {
            let key = vault_store::unlock(&file, passphrase)?;
            lock(&state.vault).set_session(key);
            Ok(UnlockOutcome { created: false, recovery_key: None })
        }
        None => {
            let (file, key) = vault_store::create(passphrase)?;
            // Save first, so the vault is never unlocked with a passphrase that was not stored.
            vault_store::save(path, &file)?;
            let recovery_key = vault_keyring::encode_recovery_key(&key);
            lock(&state.vault).set_session(key);
            Ok(UnlockOutcome { created: true, recovery_key: Some(recovery_key) })
        }
    }
}

fn require_unlocked(state: &AppState, message: &str) -> Result<(), String> {
    if lock(&state.vault).unlocked {
        Ok(())
    } else {
        Err(message.into())
    }
}

/// Re-wrap the vault key under a new passphrase. Existing encrypted files stay readable.
#[tauri::command]
pub async fn vault_change_passphrase(
    old_passphrase: String,
    new_passphrase: String,
    app: AppHandle,
) -> Result<(), String> {
    blocking::run(move || {
        let path = vault_file(&app)?;
        require_unlocked(&app.state::<AppState>(), "Unlock the vault to change its passphrase")?;
        let file = vault_store::load(&path)?.ok_or_else(|| "The vault file is missing. Use your recovery key to rebuild it.".to_string())?;
        let changed = vault_store::change_passphrase(&file, &old_passphrase, &new_passphrase)?;
        vault_store::save(&path, &changed)
    })
    .await
}

/// The recovery key for the current vault. Needs the passphrase again.
#[tauri::command]
pub async fn vault_recovery_key(passphrase: String, app: AppHandle) -> Result<String, String> {
    blocking::run(move || {
        let path = vault_file(&app)?;
        require_unlocked(&app.state::<AppState>(), "Unlock the vault to see its recovery key")?;
        let file = vault_store::load(&path)?.ok_or_else(|| "The vault file is missing. Use your recovery key to rebuild it.".to_string())?;
        let key = vault_store::unlock(&file, &passphrase)?;
        Ok(vault_keyring::encode_recovery_key(&key))
    })
    .await
}

/// Rebuild `vault.json` from the recovery key, set a new passphrase and unlock.
#[tauri::command]
pub async fn vault_recover(
    recovery_key: String,
    new_passphrase: String,
    app: AppHandle,
) -> Result<(), String> {
    blocking::run(move || {
        let path = vault_file(&app)?;
        let (_, key) = vault_store::recover(&path, &recovery_key, &new_passphrase)?;
        lock(&app.state::<AppState>().vault).set_session(key);
        Ok(())
    })
    .await
}

#[tauri::command]
pub fn lock_sovereign_vault(state: State<'_, AppState>) -> bool {
    lock(&state.vault).clear_session();
    false
}

#[tauri::command]
pub fn check_vault_status(state: State<'_, AppState>) -> bool {
    lock(&state.vault).unlocked
}

#[tauri::command]
pub async fn process_photo_render(req: PhotoRenderRequest) -> Result<PhotoRenderResult, String> {
    blocking::run(move || {
        let data = B64
            .decode(req.image_base64.as_bytes())
            .map_err(|_| "Invalid base64 image data".to_string())?;
        media::process_photo_bytes(&data, &req.adjustments, &req.output_format, req.quality)
            .map_err(|e| e.to_string())
    })
    .await
}

/// The only folder the media commands may read, write or delete in.
pub fn media_temp_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .temp_dir()
        .map_err(|e| format!("Could not find temp dir: {e}"))?
        .join("cloudbreak-media"))
}

/// Require `path` to be inside the media temp folder, so the web view cannot point these commands at other files.
fn in_media_temp(app: &AppHandle, path: &str) -> Result<std::path::PathBuf, String> {
    let temp = media_temp_dir(app)?;
    crate::local_fs::resolve_in_roots(&[temp], std::path::Path::new(path))
        .map_err(|_| "Media files must be in the app's temporary media folder".to_string())
}

/// Whether ffmpeg is available (bundled sidecar, Homebrew, or PATH).
#[tauri::command]
pub async fn ffmpeg_status() -> Result<FfmpegStatus, String> {
    blocking::run_infallible(media::ffmpeg_status).await
}

#[tauri::command]
pub async fn trim_video_stream(
    mut req: VideoTrimRequest,
    app: AppHandle,
) -> Result<MediaProcessResult, String> {
    blocking::run(move || {
        let roots = app.state::<crate::local_fs::LocalRoots>();
        // The source is a staged copy, or a file in a folder the user added (so big videos are not copied around).
        let input = in_media_temp(&app, &req.input_path).or_else(|_| {
            crate::local_fs::resolve_in_roots(&crate::local_fs::snapshot(&roots), std::path::Path::new(&req.input_path))
                .map_err(|_| "The video must be in an added folder".to_string())
        })?;
        req.input_path = input.to_string_lossy().into_owned();
        req.output_path = in_media_temp(&app, &req.output_path)?.to_string_lossy().into_owned();
        let Some(job_id) = req.job_id.clone() else {
            return media::trim_video_stream(&req).map_err(|e| e.to_string());
        };
        let jobs = app.state::<Jobs>();
        let guard = jobs.start(&job_id);
        let mut steps = PercentSteps::new();
        media::trim_video_stream_with(&req, &|| guard.is_cancelled(), &mut |percent| {
            if let Some(percent) = steps.step(percent) {
                emit_progress(&app, &job_id, percent);
            }
        })
        .map_err(|e| e.to_string())
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageTempRequest {
    pub data_base64: String,
    pub extension: String,
}

/// Write media bytes into the app temp folder. Used to stage blob/URL downloads for ffmpeg.
#[tauri::command]
pub async fn media_stage_temp(req: StageTempRequest, app: AppHandle) -> Result<String, String> {
    blocking::run(move || {
        let data = B64
            .decode(req.data_base64.as_bytes())
            .map_err(|_| "Invalid base64 media data".to_string())?;
        if data.len() > 200 * 1024 * 1024 {
            return Err("Media file exceeds the 200 MB staging limit".into());
        }
        let temp = media_temp_dir(&app)?;
        let path = media::stage_temp_file(&temp, &data, &req.extension).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadTempRequest {
    pub path: String,
}

/// Read a staged/output media file as base64 (capped at 200 MB).
#[tauri::command]
pub async fn media_read_temp(req: ReadTempRequest, app: AppHandle) -> Result<String, String> {
    blocking::run(move || {
        let path = in_media_temp(&app, &req.path)?;
        let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        if meta.len() > 200 * 1024 * 1024 {
            return Err("Output file exceeds the 200 MB read limit".into());
        }
        let data = std::fs::read(&path).map_err(|e| e.to_string())?;
        Ok(B64.encode(data))
    })
    .await
}

#[tauri::command]
pub async fn media_cleanup_temp(req: ReadTempRequest, app: AppHandle) -> Result<(), String> {
    blocking::run(move || {
        let path = in_media_temp(&app, &req.path)?;
        if path.is_file() {
            std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;
    use std::time::{Duration, Instant};

    const PASS: &str = "correct horse battery staple";

    fn state() -> AppState {
        AppState {
            storage: Mutex::new(StorageManager::new()),
            vault: Mutex::new(VaultState::default()),
        }
    }

    fn vault_path() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("cloudbreak-vault-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(vault_store::VAULT_FILE)
    }

    fn unlocked(result: Result<UnlockOutcome, String>) -> Result<(), String> {
        result.map(|_| ())
    }

    #[test]
    fn first_unlock_saves_the_vault_and_later_unlocks_check_it() {
        let path = vault_path();
        let st = state();
        let first = unlock_with(&st, &path, PASS).unwrap();
        assert!(first.created);
        assert!(first.recovery_key.is_some());
        assert!(path.exists());
        lock(&st.vault).clear_session();

        assert_eq!(unlocked(unlock_with(&st, &path, "not the passphrase")), Err("Incorrect passphrase".into()));
        assert!(!lock(&st.vault).unlocked);
        let again = unlock_with(&st, &path, PASS).unwrap();
        assert!(!again.created);
        assert!(again.recovery_key.is_none());
        assert!(lock(&st.vault).unlocked);
    }

    #[test]
    fn the_vault_lock_is_free_while_the_key_is_being_derived() {
        let path = vault_path();
        let st = Arc::new(state());
        unlock_with(&st, &path, PASS).unwrap();
        lock(&st.vault).clear_session();

        let worker = {
            let st = Arc::clone(&st);
            let path = path.clone();
            thread::spawn(move || unlock_with(&st, &path, PASS))
        };
        // Lock/status checks come from the UI thread; they must not wait for PBKDF2.
        let started = Instant::now();
        let mut checked_while_locked = false;
        while !worker.is_finished() && started.elapsed() < Duration::from_secs(60) {
            if let Ok(vault) = st.vault.try_lock() {
                if !vault.unlocked {
                    checked_while_locked = true;
                    break;
                }
            }
        }
        assert_eq!(unlocked(worker.join().unwrap()), Ok(()));
        assert!(checked_while_locked, "vault mutex was held for the whole unlock");
    }

    #[test]
    fn two_first_unlocks_at_once_agree_on_one_vault() {
        let path = vault_path();
        let st = Arc::new(state());
        let handles: Vec<_> = (0..2)
            .map(|_| {
                let st = Arc::clone(&st);
                let path = path.clone();
                thread::spawn(move || unlock_with(&st, &path, PASS))
            })
            .collect();
        let created: Vec<bool> = handles
            .into_iter()
            .map(|h| h.join().unwrap().expect("unlock").created)
            .collect();
        assert_eq!(created.iter().filter(|c| **c).count(), 1, "exactly one unlock creates the vault");
        let saved = vault_store::load(&path).unwrap().expect("saved vault");
        assert!(vault_store::unlock(&saved, PASS).is_ok());
        assert!(lock(&st.vault).unlocked);
    }
}
