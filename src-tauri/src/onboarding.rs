//! First-run state, and the macOS permission prompts that must wait for it.
//!
//! The Files and Folders, Local Network and Full Disk Access nudges used to fire 1.5 s after every
//! launch, before the user had seen anything. They now run once the welcome screen is finished (or,
//! for people who already use the app, on the first launch after this change). Returning users keep
//! the old behaviour from then on: the nudges run at startup, each guarded by its own marker file.

use serde::Serialize;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

const DONE_FLAG: &str = "onboarding_done.flag";
/// Files that only exist once someone has used the app.
const EXISTING_DATA_FILES: &[&str] = &["local_roots.json", "vault.json", "cloud_hosts.json", "terminal_optin.json"];

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("Could not find the app data folder: {e}"))
}

pub fn is_done(app: &AppHandle) -> bool {
    data_dir(app).map(|d| d.join(DONE_FLAG).exists()).unwrap_or(false)
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OnboardingStatus {
    pub done: bool,
    /// The app data folder already holds data from earlier use, so the welcome screen is not needed.
    pub has_existing_data: bool,
}

fn status_in(dir: &std::path::Path) -> OnboardingStatus {
    OnboardingStatus {
        done: dir.join(DONE_FLAG).exists(),
        has_existing_data: EXISTING_DATA_FILES.iter().any(|f| dir.join(f).exists()),
    }
}

#[tauri::command]
pub fn onboarding_status(app: AppHandle) -> Result<OnboardingStatus, String> {
    // The in-app self-test (`npm run test:app`) drives the real UI in a throwaway data folder.
    // It must not meet the welcome screen.
    if std::env::var_os("CLOUDBREAK_SELFTEST_DIR").is_some() {
        return Ok(OnboardingStatus { done: true, has_existing_data: true });
    }
    Ok(status_in(&data_dir(&app)?))
}

fn mark_done(dir: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create the app data folder: {e}"))?;
    std::fs::write(dir.join(DONE_FLAG), b"1").map_err(|e| format!("Could not save the setup state: {e}"))
}

/// The welcome screen is finished or skipped: remember it, then let the permission prompts run.
#[tauri::command]
pub fn onboarding_complete(app: AppHandle) -> Result<(), String> {
    mark_done(&data_dir(&app)?)?;
    start_permission_nudges(app);
    Ok(())
}

/// macOS privacy: Local Network, Files and Folders prompts, then Full Disk Access Settings.
/// Delayed so the system dialogs do not compete with the window showing.
#[cfg(target_os = "macos")]
pub fn start_permission_nudges(handle: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1500));
        let data_dir = handle.path().app_data_dir().ok();
        let write_marker = |name: &str| {
            if let Some(dir) = &data_dir {
                let _ = std::fs::create_dir_all(dir);
                let _ = std::fs::write(dir.join(name), b"1");
            }
        };
        let has_marker = |name: &str| -> bool {
            data_dir.as_ref().map(|d| d.join(name).exists()).unwrap_or(false)
        };

        // Files and Folders: Desktop, Documents, Downloads, Movies, Photos, Applications.
        if !has_marker("files_folders_nudged.flag") {
            crate::macos_full_disk_access::nudge_files_and_folders_prompts();
            write_marker("files_folders_nudged.flag");
        }

        crate::macos_local_network::request_access();
        // Short-lived helpers can miss the Local Network alert; linger briefly.
        std::thread::sleep(std::time::Duration::from_secs(2));

        // Full Disk Access has no system dialog — open Settings once per install if missing.
        if !crate::macos_full_disk_access::has_full_disk_access()
            && !has_marker("fda_settings_opened.flag")
        {
            let _ = crate::macos_full_disk_access::open_settings();
            write_marker("fda_settings_opened.flag");
        }
    });
}

#[cfg(not(target_os = "macos"))]
pub fn start_permission_nudges(_handle: AppHandle) {}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        std::env::temp_dir().join(format!("cloudbreak-onboarding-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn a_fresh_folder_is_new_and_not_done() {
        let dir = temp_dir();
        assert_eq!(status_in(&dir), OnboardingStatus { done: false, has_existing_data: false });
    }

    #[test]
    fn earlier_use_is_detected_from_saved_files() {
        let dir = temp_dir();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("local_roots.json"), b"[]").unwrap();
        assert_eq!(status_in(&dir), OnboardingStatus { done: false, has_existing_data: true });
    }

    #[test]
    fn marking_done_is_remembered() {
        let dir = temp_dir();
        mark_done(&dir).unwrap();
        assert!(status_in(&dir).done);
    }
}
