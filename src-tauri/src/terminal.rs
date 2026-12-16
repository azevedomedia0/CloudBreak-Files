//! Interactive PTY shell sessions (macOS Terminal–style zsh/bash).
//! Output is streamed to the webview via `terminal-data` / `terminal-exit` events.
//!
//! A terminal is arbitrary code execution as the user, so it is off by default. The user turns it
//! on in a native dialog the web view cannot click (`terminal_set_enabled`); the choice is stored in
//! the app data folder, and `terminal_create` refuses while it is off. New shells start inside a
//! folder the user added to Cloudbreak. That is a starting point, not a sandbox: once a shell is
//! running it can `cd` anywhere the user can.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use uuid::Uuid;

use crate::local_fs::{resolve_in_roots, snapshot, LocalRoots};

const OPT_IN_FILE: &str = "terminal_optin.json";
const MAX_SESSIONS: usize = 8;
const MAX_WRITE_BYTES: usize = 64 * 1024;

const EVENT_DATA: &str = "terminal-data";
const EVENT_EXIT: &str = "terminal-exit";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalDataPayload {
    id: String,
    data: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalExitPayload {
    id: String,
    code: Option<i32>,
}

struct TerminalSession {
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

pub struct TerminalState {
    sessions: Mutex<HashMap<String, Arc<TerminalSession>>>,
    enabled: Mutex<Option<bool>>,
}

impl Default for TerminalState {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            enabled: Mutex::new(None),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct OptIn {
    enabled: bool,
}

fn opt_in_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not find the app data folder: {e}"))?
        .join(OPT_IN_FILE))
}

/// Missing file means the user never opted in. An unreadable file is an error, never "enabled".
fn load_opt_in(file: &Path) -> Result<bool, String> {
    match std::fs::read(file) {
        Ok(bytes) => serde_json::from_slice::<OptIn>(&bytes)
            .map(|o| o.enabled)
            .map_err(|e| format!("Corrupt terminal setting: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("Could not read the terminal setting: {e}")),
    }
}

fn save_opt_in(file: &Path, enabled: bool) -> Result<(), String> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("Could not create the app data folder: {e}"))?;
    }
    let json = serde_json::to_vec(&OptIn { enabled }).map_err(|e| e.to_string())?;
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("Could not save the terminal setting: {e}"))?;
    std::fs::rename(&tmp, file).map_err(|e| format!("Could not save the terminal setting: {e}"))
}

impl TerminalState {
    fn is_enabled(&self, app: &AppHandle) -> Result<bool, String> {
        let mut guard = self.enabled.lock().map_err(|e| e.to_string())?;
        if let Some(v) = *guard {
            return Ok(v);
        }
        let v = load_opt_in(&opt_in_file(app)?)?;
        *guard = Some(v);
        Ok(v)
    }

    fn require_enabled(&self, app: &AppHandle) -> Result<(), String> {
        if self.is_enabled(app)? {
            Ok(())
        } else {
            Err("The terminal is turned off. Turn it on in Preferences first.".into())
        }
    }
}

/// Folder a new shell starts in: the requested one if it is inside an added folder, otherwise the
/// first added folder. With no added folders there is nowhere safe to start.
fn resolve_start_dir(roots: &[PathBuf], requested: Option<&str>) -> Result<PathBuf, String> {
    let requested = requested.map(str::trim).filter(|s| !s.is_empty());
    let dir = match requested {
        Some(path) => resolve_in_roots(roots, Path::new(path))?,
        None => {
            let first = roots
                .first()
                .ok_or("Add a folder to Cloudbreak first. The terminal opens inside a folder you added.")?;
            resolve_in_roots(roots, first)?
        }
    };
    if !dir.is_dir() {
        return Err("The terminal can only start in a folder".into());
    }
    Ok(dir)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalStatus {
    enabled: bool,
}

#[tauri::command]
pub fn terminal_status(app: AppHandle, state: State<'_, TerminalState>) -> Result<TerminalStatus, String> {
    Ok(TerminalStatus {
        enabled: state.is_enabled(&app)?,
    })
}

/// Turn the terminal on or off. Turning it on needs the user to confirm in a native dialog.
/// Turning it off also closes every open shell. Returns the new state.
#[tauri::command]
pub async fn terminal_set_enabled(
    app: AppHandle,
    state: State<'_, TerminalState>,
    enabled: bool,
) -> Result<bool, String> {
    if enabled {
        let dialog_app = app.clone();
        let confirmed = tauri::async_runtime::spawn_blocking(move || {
            dialog_app
                .dialog()
                .message(
                    "The terminal gives CloudBreak Files a real shell that runs as you, with access to \
                     everything your account can read or change. It starts in a folder you added, but \
                     it can go anywhere.\n\nAnything that can run code inside the app window could \
                     type into it, so only turn this on if you need it.",
                )
                .title("Turn on the terminal?")
                .buttons(MessageDialogButtons::OkCancelCustom("Turn on".into(), "Cancel".into()))
                .blocking_show()
        })
        .await
        .map_err(|e| e.to_string())?;
        if !confirmed {
            return state.is_enabled(&app);
        }
    }
    save_opt_in(&opt_in_file(&app)?, enabled)?;
    *state.enabled.lock().map_err(|e| e.to_string())? = Some(enabled);
    if !enabled {
        let sessions: Vec<Arc<TerminalSession>> = {
            let mut map = state.sessions.lock().map_err(|e| e.to_string())?;
            map.drain().map(|(_, s)| s).collect()
        };
        for session in sessions {
            if let Ok(mut killer) = session.killer.lock() {
                let _ = killer.kill();
            }
        }
    }
    Ok(enabled)
}

fn default_shell() -> String {
    std::env::var("SHELL").unwrap_or_else(|_| {
        if cfg!(target_os = "windows") {
            "powershell.exe".into()
        } else {
            "/bin/zsh".into()
        }
    })
}

#[tauri::command]
pub async fn terminal_create(
    app: AppHandle,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
) -> Result<String, String> {
    crate::blocking::run(move || terminal_create_blocking(app, cols, rows, cwd)).await
}

/// Opening the PTY and starting a login shell is a fork/exec, so it stays off the UI thread.
fn terminal_create_blocking(
    app: AppHandle,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
) -> Result<String, String> {
    let state = app.state::<TerminalState>();
    let roots = app.state::<LocalRoots>();
    state.require_enabled(&app)?;
    if state.sessions.lock().map_err(|e| e.to_string())?.len() >= MAX_SESSIONS {
        return Err(format!("At most {MAX_SESSIONS} terminal tabs can be open at once"));
    }
    let cols = cols.max(20);
    let rows = rows.max(5);
    let cwd = resolve_start_dir(&snapshot(&roots), cwd.as_deref())?;
    let shell = default_shell();

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty failed: {e}"))?;

    let mut cmd = CommandBuilder::new(&shell);
    // Login shell so PATH / profile match Terminal.app
    if !cfg!(target_os = "windows") {
        cmd.arg("-l");
    }
    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "CloudbreakFiles");

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("spawn {shell} failed: {e}"))?;

    let killer = child.clone_killer();

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("clone reader failed: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("take writer failed: {e}"))?;

    let id = Uuid::new_v4().to_string();
    let session = Arc::new(TerminalSession {
        writer: Mutex::new(writer),
        master: Mutex::new(pair.master),
        killer: Mutex::new(killer),
    });

    state
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .insert(id.clone(), Arc::clone(&session));

    let app_data = app.clone();
    let id_data = id.clone();
    std::thread::Builder::new()
        .name(format!("pty-read-{id}"))
        .spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let data = String::from_utf8_lossy(&buf[..n]).into_owned();
                        let _ = app_data.emit(
                            EVENT_DATA,
                            TerminalDataPayload {
                                id: id_data.clone(),
                                data,
                            },
                        );
                    }
                    Err(_) => break,
                }
            }
        })
        .map_err(|e| format!("reader thread failed: {e}"))?;

    let app_exit = app.clone();
    let id_exit = id.clone();
    std::thread::Builder::new()
        .name(format!("pty-wait-{id}"))
        .spawn(move || {
            let code = match child.wait() {
                Ok(status) => Some(status.exit_code() as i32),
                Err(_) => None,
            };
            let _ = app_exit.emit(
                EVENT_EXIT,
                TerminalExitPayload {
                    id: id_exit.clone(),
                    code,
                },
            );
        })
        .map_err(|e| format!("wait thread failed: {e}"))?;

    Ok(id)
}

#[tauri::command]
pub fn terminal_write(app: AppHandle, state: State<'_, TerminalState>, id: String, data: String) -> Result<(), String> {
    state.require_enabled(&app)?;
    if data.len() > MAX_WRITE_BYTES {
        return Err("That is too much to send to the terminal at once".into());
    }
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions
        .get(&id)
        .ok_or_else(|| format!("unknown terminal session {id}"))?;
    let mut writer = session.writer.lock().map_err(|e| e.to_string())?;
    writer
        .write_all(data.as_bytes())
        .map_err(|e| format!("write failed: {e}"))?;
    writer.flush().map_err(|e| format!("flush failed: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn terminal_resize(
    state: State<'_, TerminalState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let cols = cols.max(20);
    let rows = rows.max(5);
    let sessions = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = sessions
        .get(&id)
        .ok_or_else(|| format!("unknown terminal session {id}"))?;
    let master = session.master.lock().map_err(|e| e.to_string())?;
    master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("resize failed: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn terminal_kill(state: State<'_, TerminalState>, id: String) -> Result<(), String> {
    let session = {
        let mut sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        sessions.remove(&id)
    };
    if let Some(session) = session {
        if let Ok(mut killer) = session.killer.lock() {
            let _ = killer.kill();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cb-term-{tag}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn terminal_is_off_by_default_and_round_trips() {
        let dir = temp_dir("optin");
        let file = dir.join(OPT_IN_FILE);
        assert_eq!(load_opt_in(&file), Ok(false));
        save_opt_in(&file, true).unwrap();
        assert_eq!(load_opt_in(&file), Ok(true));
        save_opt_in(&file, false).unwrap();
        assert_eq!(load_opt_in(&file), Ok(false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_setting_is_an_error_not_enabled() {
        let dir = temp_dir("corrupt");
        let file = dir.join(OPT_IN_FILE);
        std::fs::write(&file, b"{\"enabled\": maybe").unwrap();
        assert!(load_opt_in(&file).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn start_dir_defaults_to_first_added_folder() {
        let root = temp_dir("root");
        let got = resolve_start_dir(std::slice::from_ref(&root), None).unwrap();
        assert_eq!(got, root);
        assert_eq!(resolve_start_dir(std::slice::from_ref(&root), Some("  ")).unwrap(), root);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn start_dir_requires_an_added_folder() {
        assert!(resolve_start_dir(&[], None).is_err());
        let root = temp_dir("only");
        assert!(resolve_start_dir(std::slice::from_ref(&root), Some("/")).is_err());
        assert!(resolve_start_dir(std::slice::from_ref(&root), Some("/etc")).is_err());
        assert!(resolve_start_dir(std::slice::from_ref(&root), Some("relative/path")).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn start_dir_accepts_subfolders_but_not_dotdot_escapes_or_files() {
        let root = temp_dir("sub");
        let child = root.join("project");
        std::fs::create_dir_all(&child).unwrap();
        let file = root.join("note.txt");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(resolve_start_dir(std::slice::from_ref(&root), child.to_str()).unwrap(), child);
        let escape = format!("{}/project/../..", root.display());
        assert!(resolve_start_dir(std::slice::from_ref(&root), Some(&escape)).is_err());
        assert!(resolve_start_dir(std::slice::from_ref(&root), file.to_str()).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn start_dir_refuses_symlink_out_of_root() {
        let root = temp_dir("link-root");
        let outside = temp_dir("link-outside");
        let link = root.join("escape");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert!(resolve_start_dir(std::slice::from_ref(&root), link.to_str()).is_err());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }
}
