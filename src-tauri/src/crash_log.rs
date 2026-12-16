//! Crash log: a panic hook that appends to `cloudbreak.log` in the app log folder, plus "reveal".
//!
//! Only panics are written, with the thread, source location, message and a backtrace. Nothing from
//! the web view is written, so file names, tokens and passphrases that the UI handles never land here.
//! The file is capped: past `MAX_LOG_BYTES` it is moved to `cloudbreak.log.1` (one old copy is kept).

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager};

const LOG_FILE: &str = "cloudbreak.log";
const MAX_LOG_BYTES: u64 = 1024 * 1024;

pub fn log_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_log_dir().map_err(|e| format!("No log folder: {e}"))
}

fn rotate_if_large(file: &Path) {
    if fs::metadata(file).map(|m| m.len() > MAX_LOG_BYTES).unwrap_or(false) {
        let _ = fs::rename(file, file.with_extension("log.1"));
    }
}

/// One crash entry as text.
fn format_entry(timestamp: &str, version: &str, thread: &str, info: &std::panic::PanicHookInfo<'_>) -> String {
    let location = info
        .location()
        .map(|l| format!("{}:{}", l.file(), l.line()))
        .unwrap_or_else(|| "unknown location".into());
    let message = info
        .payload()
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| info.payload().downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "non-text panic payload".into());
    let backtrace = std::backtrace::Backtrace::force_capture();
    format!(
        "---- panic at {timestamp} (CloudBreak Files {version}, {os} {arch}) ----\nthread: {thread}\nat: {location}\n{message}\n{backtrace}\n\n",
        os = std::env::consts::OS,
        arch = std::env::consts::ARCH,
    )
}

fn append(dir: &Path, entry: &str) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let file = dir.join(LOG_FILE);
    rotate_if_large(&file);
    let mut out = OpenOptions::new().create(true).append(true).open(file)?;
    out.write_all(entry.as_bytes())
}

/// Write every panic to the log file, then run the previous hook (which prints to stderr).
pub fn install(app: &AppHandle) {
    let Ok(dir) = log_dir(app) else { return };
    let version = app.package_info().version.to_string();
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let entry = format_entry(
            &chrono::Utc::now().to_rfc3339(),
            &version,
            thread.name().unwrap_or("unnamed"),
            info,
        );
        let _ = append(&dir, &entry);
        previous(info);
    }));
}

fn open_folder(dir: &Path) -> Result<(), String> {
    let program = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(target_os = "windows") {
        "explorer"
    } else {
        "xdg-open"
    };
    Command::new(program)
        .arg(dir)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open the log folder: {e}"))
}

/// Show the log folder in the system file manager (created first, so it always exists).
pub fn reveal(app: &AppHandle) -> Result<(), String> {
    let dir = log_dir(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create the log folder: {e}"))?;
    open_folder(&dir)
}

#[tauri::command]
pub fn reveal_logs(app: AppHandle) -> Result<(), String> {
    reveal(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        std::env::temp_dir().join(format!("cloudbreak-log-{}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn append_creates_the_folder_and_keeps_adding() {
        let dir = temp_dir();
        append(&dir, "first\n").unwrap();
        append(&dir, "second\n").unwrap();
        assert_eq!(fs::read_to_string(dir.join(LOG_FILE)).unwrap(), "first\nsecond\n");
    }

    #[test]
    fn a_large_log_is_rotated_once() {
        let dir = temp_dir();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(LOG_FILE), vec![b'x'; (MAX_LOG_BYTES + 1) as usize]).unwrap();
        append(&dir, "fresh\n").unwrap();
        assert_eq!(fs::read_to_string(dir.join(LOG_FILE)).unwrap(), "fresh\n");
        assert!(dir.join("cloudbreak.log.1").exists());
    }

    #[test]
    fn the_hook_text_names_the_thread_location_and_message() {
        let captured = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let sink = std::sync::Arc::clone(&captured);
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            *sink.lock().unwrap() = format_entry("2026-01-01T00:00:00Z", "9.9.9", "worker-1", info);
        }));
        let _ = std::panic::catch_unwind(|| panic!("boom 42"));
        std::panic::set_hook(previous);
        let text = captured.lock().unwrap().clone();
        assert!(text.contains("CloudBreak Files 9.9.9"), "{text}");
        assert!(text.contains("thread: worker-1"), "{text}");
        assert!(text.contains("crash_log.rs"), "{text}");
        assert!(text.contains("boom 42"), "{text}");
    }
}
