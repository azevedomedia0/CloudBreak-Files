//! Byte transfers for cloud providers: upload chunks from the webview and downloads to disk.
//!
//! These share `cloud_http::send`, so they get the same host allowlist, credential injection and
//! token refresh. Files are never held whole in memory: the webview sends a few MiB at a time,
//! and downloads stream to a file in the app's temp media folder with progress events.

use crate::cloud_http::{response_headers, send_outgoing, CloudHttpResponse, CloudHosts, Outgoing, Policy};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use tokio::io::AsyncWriteExt;
use std::time::Duration;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Emitter, State};

const META_HEADER: &str = "x-cb-meta";
const CHUNK_TIMEOUT: Duration = Duration::from_secs(300);
/// Upload chunks must stay small enough for IPC and for the providers' per-request limits (`Policy` also caps them).
const MAX_CHUNK_BYTES: usize = 32 * 1024 * 1024;
const MAX_REPLY_BYTES: usize = 4 * 1024 * 1024;
pub const PROGRESS_EVENT: &str = "cloud-transfer-progress";

#[derive(Default)]
pub struct TransferState {
    cancelled: Mutex<HashSet<String>>,
}

impl TransferState {
    fn is_cancelled(&self, id: &str) -> bool {
        self.cancelled.lock().contains(id)
    }

    fn clear(&self, id: &str) {
        self.cancelled.lock().remove(id);
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChunkMeta {
    method: String,
    url: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    account_id: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProgressPayload<'a> {
    transfer_id: &'a str,
    done: u64,
    total: Option<u64>,
}

fn decode_meta(raw: &str) -> Result<ChunkMeta, String> {
    let json = percent_decode(raw)?;
    serde_json::from_str(&json).map_err(|e| format!("Invalid request metadata: {e}"))
}

fn percent_decode(raw: &str) -> Result<String, String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = raw.get(i + 1..i + 3).ok_or_else(|| "Bad request metadata".to_string())?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| "Bad request metadata".to_string())?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "Bad request metadata".to_string())
}

/// Send one binary chunk. The request body is the raw bytes; the request line, headers and account
/// travel in the `x-cb-meta` header (URL-encoded JSON).
#[tauri::command]
pub async fn cloud_http_chunk(
    request: Request<'_>,
    app: AppHandle,
    hosts: State<'_, CloudHosts>,
) -> Result<CloudHttpResponse, String> {
    let meta_raw = request
        .headers()
        .get(META_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "Missing request metadata".to_string())?;
    let meta = decode_meta(meta_raw)?;
    let body = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => return Err("Expected raw bytes".into()),
    };
    if body.len() > MAX_CHUNK_BYTES {
        return Err("Upload chunk is too large".into());
    }
    let out = Outgoing {
        method: meta.method,
        url: meta.url,
        headers: meta.headers,
        body: Some(body),
        authorization: None,
    };
    let approved = hosts.snapshot(&app)?;
    let policy = Policy::for_chunk();
    let fut = async {
        let response = send_outgoing(&app, &approved, out, meta.account_id.as_deref(), &policy).await?;
        let status = response.status().as_u16();
        let headers = response_headers(&response);
        // Upload replies are small JSON or empty; cap what is read so a hostile server cannot flood memory.
        let bytes = read_limited(response, MAX_REPLY_BYTES).await?;
        Ok::<_, String>(CloudHttpResponse { status, body: String::from_utf8_lossy(&bytes).into_owned(), headers })
    };
    tokio::time::timeout(CHUNK_TIMEOUT, fut).await.map_err(|_| "Request timed out".to_string())?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequest {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub account_id: Option<String>,
    pub transfer_id: String,
    pub file_name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub status: u16,
    /// Set for 2xx responses: the downloaded file in the app's temp media folder.
    pub path: Option<String>,
    pub size_bytes: u64,
    pub headers: HashMap<String, String>,
    /// First part of the body for error responses.
    pub error_body: String,
}

/// A provider-supplied name made safe as a single path component.
pub fn safe_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        "download".into()
    } else {
        trimmed.chars().take(180).collect()
    }
}

/// Stream a response to `<temp>/cloudbreak-media/cloud-<id>/<name>`, emitting progress as it goes.
#[tauri::command]
pub async fn cloud_http_download(
    req: DownloadRequest,
    app: AppHandle,
    hosts: State<'_, CloudHosts>,
    transfers: State<'_, TransferState>,
) -> Result<DownloadResult, String> {
    let id = req.transfer_id.clone();
    let result = match hosts.snapshot(&app) {
        Ok(approved) => download_inner(req, &app, &approved, &transfers).await,
        Err(e) => Err(e),
    };
    transfers.clear(&id);
    result
}

async fn download_inner(
    req: DownloadRequest,
    app: &AppHandle,
    approved: &HashSet<String>,
    transfers: &TransferState,
) -> Result<DownloadResult, String> {
    let out = Outgoing {
        method: req.method.clone(),
        url: req.url.clone(),
        headers: req.headers.clone(),
        body: req.body.clone().map(String::into_bytes),
        authorization: None,
    };
    let mut response = send_outgoing(app, approved, out, req.account_id.as_deref(), &Policy::for_download()).await?;
    let status = response.status().as_u16();
    let headers = response_headers(&response);

    if !response.status().is_success() {
        let mut error_body = Vec::new();
        while let Ok(Some(chunk)) = response.chunk().await {
            error_body.extend_from_slice(&chunk);
            if error_body.len() >= 2048 {
                break;
            }
        }
        return Ok(DownloadResult {
            status,
            path: None,
            size_bytes: 0,
            headers,
            error_body: String::from_utf8_lossy(&error_body).into_owned(),
        });
    }

    let total = response.content_length();
    let dir = crate::commands::media_temp_dir(app)?.join(format!("cloud-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir_all(&dir).await.map_err(|e| format!("Could not create the download folder: {e}"))?;
    let dest = dir.join(safe_file_name(&req.file_name));
    let mut file = tokio::fs::File::create(&dest).await.map_err(|e| format!("Could not create the download file: {e}"))?;

    let mut written: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    let outcome: Result<(), String> = async {
        while let Some(chunk) = response.chunk().await.map_err(|e| format!("Download failed: {e}"))? {
            if transfers.is_cancelled(&req.transfer_id) {
                return Err("Download cancelled".into());
            }
            file.write_all(&chunk).await.map_err(|e| format!("Could not write the download: {e}"))?;
            written += chunk.len() as u64;
            if last_emit.elapsed() >= Duration::from_millis(120) {
                last_emit = std::time::Instant::now();
                let _ = app.emit(PROGRESS_EVENT, ProgressPayload { transfer_id: &req.transfer_id, done: written, total });
            }
        }
        file.flush().await.map_err(|e| e.to_string())
    }
    .await;

    if let Err(message) = outcome {
        drop(file);
        remove_download_dir(&dest).await;
        return Err(message);
    }
    let _ = app.emit(PROGRESS_EVENT, ProgressPayload { transfer_id: &req.transfer_id, done: written, total: Some(written) });
    Ok(DownloadResult {
        status,
        path: Some(dest.to_string_lossy().into_owned()),
        size_bytes: written,
        headers,
        error_body: String::new(),
    })
}

async fn remove_download_dir(file: &Path) {
    let _ = tokio::fs::remove_file(file).await;
    if let Some(dir) = file.parent() {
        let _ = tokio::fs::remove_dir(dir).await;
    }
}

/// Read at most `limit` bytes of a response body, failing if there is more.
async fn read_limited(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| format!("Failed to read body: {e}"))? {
        if bytes.len() + chunk.len() > limit {
            return Err("Response is too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Stop a running download. Uploads are driven chunk by chunk from the webview and stop there.
#[tauri::command]
pub fn cloud_transfer_cancel(transfer_id: String, transfers: State<'_, TransferState>) {
    transfers.cancelled.lock().insert(transfer_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_round_trips_through_percent_encoding() {
        let json = r#"{"method":"PUT","url":"https://www.googleapis.com/upload/x?upload_id=a b","headers":{"Content-Range":"bytes 0-9/10","X-Name":"é"},"accountId":"gdrive"}"#;
        let encoded: String = json
            .bytes()
            .map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") })
            .collect();
        let meta = decode_meta(&encoded).unwrap();
        assert_eq!(meta.method, "PUT");
        assert_eq!(meta.account_id.as_deref(), Some("gdrive"));
        assert_eq!(meta.headers["X-Name"], "é");
        assert!(decode_meta("%zz").is_err());
        assert!(decode_meta("%4").is_err());
    }

    #[test]
    fn download_names_cannot_escape_the_folder() {
        assert_eq!(safe_file_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(safe_file_name("a/b\\c.txt"), "a_b_c.txt");
        assert_eq!(safe_file_name(".."), "download");
        assert_eq!(safe_file_name("   "), "download");
        assert_eq!(safe_file_name("photo 1.jpg"), "photo 1.jpg");
        assert!(!safe_file_name(&"x".repeat(500)).is_empty());
    }

    #[test]
    fn cancel_flags_are_per_transfer() {
        let state = TransferState::default();
        state.cancelled.lock().insert("a".into());
        assert!(state.is_cancelled("a"));
        assert!(!state.is_cancelled("b"));
        state.clear("a");
        assert!(!state.is_cancelled("a"));
    }
}
