//! OAuth 2.0 (authorization code + PKCE, loopback redirect) for Google Drive, Dropbox and OneDrive.
//!
//! The whole flow runs in Rust. The webview only learns that an account is connected: the access
//! token, refresh token and expiry live in the OS keychain (`credentials_store`) and are attached
//! to requests by `cloud_http`, which refreshes them before they expire and again after a 401.
//! If a refresh fails for good the account is flagged `needs_reconnect`.
//!
//! Client IDs are not built in. They come from, in order: the environment
//! (`CLOUDBREAK_<PROVIDER>_CLIENT_ID`, optional `_CLIENT_SECRET` and `_REDIRECT_PORT`), the file
//! `cloud_oauth.json` in the app data folder, or a build-time environment variable of the same
//! name. See `docs/cloud-accounts.md`.

use crate::blocking;
use crate::credentials_store::{load_credentials, store_credentials, ProviderCredentials};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngExt;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;

pub const NEEDS_RECONNECT: &str = "NEEDS_RECONNECT";
const CALLBACK_PATH: &str = "/callback";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);
/// Refresh this many seconds before the access token expires.
const REFRESH_MARGIN_SECS: i64 = 120;

pub struct OAuthProvider {
    pub name: &'static str,
    pub account_id: &'static str,
    pub endpoint: &'static str,
    pub env_prefix: &'static str,
    pub config_key: &'static str,
    pub auth_url: &'static str,
    pub token_url: &'static str,
    pub scopes: &'static str,
    pub extra_auth_params: &'static [(&'static str, &'static str)],
    pub redirect_host: &'static str,
    /// 0 picks a free port. Dropbox needs an exact redirect URI, so it defaults to a fixed port.
    pub default_port: u16,
}

pub const PROVIDERS: &[OAuthProvider] = &[
    OAuthProvider {
        name: "Google Drive",
        account_id: "gdrive",
        endpoint: "https://www.googleapis.com/drive/v3",
        env_prefix: "CLOUDBREAK_GOOGLE",
        config_key: "google",
        auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
        token_url: "https://oauth2.googleapis.com/token",
        scopes: "https://www.googleapis.com/auth/drive",
        extra_auth_params: &[("access_type", "offline"), ("prompt", "consent")],
        redirect_host: "127.0.0.1",
        default_port: 0,
    },
    OAuthProvider {
        name: "Dropbox",
        account_id: "dropbox",
        endpoint: "https://api.dropboxapi.com/2",
        env_prefix: "CLOUDBREAK_DROPBOX",
        config_key: "dropbox",
        auth_url: "https://www.dropbox.com/oauth2/authorize",
        token_url: "https://api.dropboxapi.com/oauth2/token",
        scopes: "account_info.read files.metadata.read files.metadata.write files.content.read files.content.write",
        extra_auth_params: &[("token_access_type", "offline")],
        redirect_host: "127.0.0.1",
        default_port: 53682,
    },
    OAuthProvider {
        name: "OneDrive",
        account_id: "s3",
        endpoint: "https://graph.microsoft.com/v1.0",
        env_prefix: "CLOUDBREAK_ONEDRIVE",
        config_key: "onedrive",
        auth_url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
        token_url: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
        scopes: "offline_access User.Read Files.ReadWrite",
        extra_auth_params: &[("prompt", "select_account")],
        redirect_host: "localhost",
        default_port: 0,
    },
];

pub fn provider_by_name(name: &str) -> Option<&'static OAuthProvider> {
    PROVIDERS.iter().find(|p| p.name == name)
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClientConfig {
    pub client_id: String,
    pub client_secret: Option<String>,
    pub redirect_port: Option<u16>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigEntry {
    client_id: Option<String>,
    client_secret: Option<String>,
    redirect_port: Option<u16>,
}

fn build_time_value(env_name: &str) -> Option<&'static str> {
    match env_name {
        "CLOUDBREAK_GOOGLE_CLIENT_ID" => option_env!("CLOUDBREAK_GOOGLE_CLIENT_ID"),
        "CLOUDBREAK_GOOGLE_CLIENT_SECRET" => option_env!("CLOUDBREAK_GOOGLE_CLIENT_SECRET"),
        "CLOUDBREAK_DROPBOX_CLIENT_ID" => option_env!("CLOUDBREAK_DROPBOX_CLIENT_ID"),
        "CLOUDBREAK_ONEDRIVE_CLIENT_ID" => option_env!("CLOUDBREAK_ONEDRIVE_CLIENT_ID"),
        _ => None,
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// Resolve the OAuth client for a provider. `env` is injected so tests do not touch the process environment.
pub fn resolve_client_config(
    provider: &OAuthProvider,
    config_dir: Option<&Path>,
    env: &dyn Fn(&str) -> Option<String>,
) -> Option<ClientConfig> {
    let id_key = format!("{}_CLIENT_ID", provider.env_prefix);
    let secret_key = format!("{}_CLIENT_SECRET", provider.env_prefix);
    let port_key = format!("{}_REDIRECT_PORT", provider.env_prefix);

    let file_entry: Option<ConfigEntry> = config_dir
        .map(|dir| dir.join("cloud_oauth.json"))
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<HashMap<String, ConfigEntry>>(&raw).ok())
        .and_then(|mut map| map.remove(provider.config_key));

    let client_id = non_empty(env(&id_key))
        .or_else(|| non_empty(file_entry.as_ref().and_then(|e| e.client_id.clone())))
        .or_else(|| non_empty(build_time_value(&id_key).map(str::to_string)))?;
    let client_secret = non_empty(env(&secret_key))
        .or_else(|| non_empty(file_entry.as_ref().and_then(|e| e.client_secret.clone())))
        .or_else(|| non_empty(build_time_value(&secret_key).map(str::to_string)));
    let redirect_port = env(&port_key)
        .and_then(|v| v.trim().parse::<u16>().ok())
        .or_else(|| file_entry.as_ref().and_then(|e| e.redirect_port));

    Some(ClientConfig { client_id, client_secret, redirect_port })
}

fn client_config_for(app: &AppHandle, provider: &OAuthProvider) -> Option<ClientConfig> {
    let dir = app.path().app_data_dir().ok();
    resolve_client_config(provider, dir.as_deref(), &|key| std::env::var(key).ok())
}

fn validate_saved_client(provider: &OAuthProvider, client_id: &str, client_secret: Option<&str>) -> Result<(String, Option<String>), String> {
    let client_id = client_id.trim().to_string();
    if client_id.is_empty() || client_id.len() > 256 {
        return Err(format!("Enter the {} client ID.", provider.name));
    }
    if provider.name == "Google Drive" && !client_id.ends_with(".apps.googleusercontent.com") {
        return Err("Enter the Google Desktop client ID. It ends with .apps.googleusercontent.com.".into());
    }
    let client_secret = client_secret.map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
    if let Some(secret) = &client_secret {
        if secret.len() > 256 {
            return Err("The client secret is too long.".into());
        }
    }
    if provider.name == "Google Drive" && client_secret.is_none() {
        return Err("Enter the Google client secret from the Desktop client.".into());
    }
    Ok((client_id, client_secret))
}

/// Save a provider client into `cloud_oauth.json`. Other providers already in the file are kept.
pub fn save_client_config(
    config_dir: &Path,
    provider: &OAuthProvider,
    client_id: &str,
    client_secret: Option<&str>,
) -> Result<(), String> {
    let (client_id, client_secret) = validate_saved_client(provider, client_id, client_secret)?;
    std::fs::create_dir_all(config_dir).map_err(|e| format!("Could not create the app data folder: {e}"))?;
    let path = config_dir.join("cloud_oauth.json");
    let mut map: HashMap<String, ConfigEntry> = match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|_| "cloud_oauth.json could not be read, so it was left unchanged.".to_string())?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
        Err(err) => return Err(format!("Could not read cloud_oauth.json: {err}")),
    };
    let previous = map.remove(provider.config_key).unwrap_or_default();
    map.insert(
        provider.config_key.to_string(),
        ConfigEntry {
            client_id: Some(client_id),
            client_secret: client_secret.or(previous.client_secret),
            redirect_port: previous.redirect_port,
        },
    );
    let raw = serde_json::to_string_pretty(&map).map_err(|e| e.to_string())?;
    let tmp = config_dir.join("cloud_oauth.json.tmp");
    std::fs::write(&tmp, raw).map_err(|e| format!("Could not save the Google client: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Could not protect cloud_oauth.json: {e}"))?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("Could not save the Google client: {e}"))?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// PKCE and the authorization URL
// ---------------------------------------------------------------------------------------------

pub fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rng().fill(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

pub fn build_auth_url(
    provider: &OAuthProvider,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    challenge: &str,
) -> Result<Url, String> {
    let mut url = Url::parse(provider.auth_url).map_err(|e| e.to_string())?;
    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("response_type", "code")
            .append_pair("client_id", client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("scope", provider.scopes)
            .append_pair("state", state)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256");
        for (key, value) in provider.extra_auth_params {
            query.append_pair(key, value);
        }
    }
    Ok(url)
}

// ---------------------------------------------------------------------------------------------
// Loopback redirect listener
// ---------------------------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
enum CallbackOutcome {
    Code(String),
    ProviderError(String),
    Ignore,
}

/// Interpret one request line like `GET /callback?code=..&state=.. HTTP/1.1`.
fn parse_callback(request_line: &str, expected_state: &str) -> CallbackOutcome {
    let mut parts = request_line.split_whitespace();
    if parts.next() != Some("GET") {
        return CallbackOutcome::Ignore;
    }
    let Some(target) = parts.next() else { return CallbackOutcome::Ignore };
    let Ok(url) = Url::parse(&format!("http://loopback{target}")) else { return CallbackOutcome::Ignore };
    if url.path() != CALLBACK_PATH {
        return CallbackOutcome::Ignore;
    }
    let query: HashMap<String, String> = url.query_pairs().into_owned().collect();
    if query.get("state").map(String::as_str) != Some(expected_state) {
        return CallbackOutcome::Ignore;
    }
    if let Some(error) = query.get("error") {
        let detail = query.get("error_description").cloned().unwrap_or_default();
        return CallbackOutcome::ProviderError(if detail.is_empty() { error.clone() } else { format!("{error}: {detail}") });
    }
    match query.get("code") {
        Some(code) if !code.is_empty() => CallbackOutcome::Code(code.clone()),
        _ => CallbackOutcome::Ignore,
    }
}

fn http_page(status: &str, title: &str, message: &str) -> String {
    let body = format!(
        "<!doctype html><meta charset=utf-8><title>{title}</title>\
         <body style=\"font-family:-apple-system,system-ui,sans-serif;background:#111;color:#eee;display:grid;place-items:center;height:100vh;margin:0\">\
         <div style=\"text-align:center\"><h2>{title}</h2><p>{message}</p></div>"
    );
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{body}",
        body.len()
    )
}

async fn wait_for_callback(
    listener: TcpListener,
    expected_state: &str,
    cancel: Arc<Notify>,
    timeout: Duration,
) -> Result<String, String> {
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    loop {
        let (mut stream, _) = tokio::select! {
            accepted = listener.accept() => accepted.map_err(|e| format!("Sign-in listener failed: {e}"))?,
            _ = &mut deadline => return Err("Sign-in timed out. Try again.".into()),
            _ = cancel.notified() => return Err("Sign-in was cancelled.".into()),
        };
        let mut buf = vec![0u8; 8192];
        let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf))
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or(0);
        let text = String::from_utf8_lossy(&buf[..read]);
        let line = text.lines().next().unwrap_or("");
        match parse_callback(line, expected_state) {
            CallbackOutcome::Code(code) => {
                let _ = stream
                    .write_all(http_page("200 OK", "Signed in", "You can close this tab and return to CloudBreak Files.").as_bytes())
                    .await;
                return Ok(code);
            }
            CallbackOutcome::ProviderError(message) => {
                let _ = stream
                    .write_all(http_page("200 OK", "Sign-in was not completed", "Return to CloudBreak Files for details.").as_bytes())
                    .await;
                return Err(format!("The provider refused the sign-in ({message})"));
            }
            CallbackOutcome::Ignore => {
                let _ = stream.write_all(http_page("404 Not Found", "Not found", "").as_bytes()).await;
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Token endpoint calls
// ---------------------------------------------------------------------------------------------

#[derive(Debug)]
pub enum TokenError {
    /// The grant is no longer valid (revoked, expired, wrong client). Signing in again is the only fix.
    Permanent(String),
    /// Network trouble or a provider outage. The saved sign-in is still good.
    Transient(String),
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

async fn post_token(token_url: &str, form: &[(&str, &str)]) -> Result<TokenResponse, TokenError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| TokenError::Transient(e.to_string()))?;
    let response = client
        .post(token_url)
        .header("Accept", "application/json")
        .form(form)
        .send()
        .await
        .map_err(|e| TokenError::Transient(format!("Could not reach the sign-in server: {e}")))?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|e| TokenError::Transient(format!("Could not read the sign-in response: {e}")))?;
    if status.is_success() {
        return serde_json::from_str::<TokenResponse>(&body)
            .map_err(|_| TokenError::Transient("The sign-in server sent an unexpected response".into()));
    }
    let error = serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string))
        .unwrap_or_default();
    let message = format!("Sign-in server returned {}{}", status.as_u16(), if error.is_empty() { String::new() } else { format!(" ({error})") });
    if status.as_u16() == 429 || status.is_server_error() {
        return Err(TokenError::Transient(message));
    }
    if status.is_client_error() {
        return Err(TokenError::Permanent(message));
    }
    Err(TokenError::Transient(message))
}

fn apply_tokens(creds: &mut ProviderCredentials, tokens: TokenResponse) {
    creds.access_token = Some(tokens.access_token);
    if let Some(refresh) = tokens.refresh_token.filter(|t| !t.is_empty()) {
        creds.refresh_token = Some(refresh);
    }
    creds.expires_at = Some(now_secs() + tokens.expires_in.unwrap_or(3600));
    creds.needs_reconnect = false;
    creds.updated_at = chrono::Utc::now().to_rfc3339();
}

/// Exchange a refresh token for a new access token. A rotated refresh token replaces the old one.
pub async fn refresh_with(
    creds: &ProviderCredentials,
    config: &ClientConfig,
    token_url: &str,
) -> Result<ProviderCredentials, TokenError> {
    let refresh_token = creds
        .refresh_token
        .clone()
        .ok_or_else(|| TokenError::Permanent("No refresh token is saved".into()))?;
    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", &refresh_token),
        ("client_id", &config.client_id),
    ];
    if let Some(secret) = &config.client_secret {
        form.push(("client_secret", secret));
    }
    let tokens = post_token(token_url, &form).await?;
    let mut next = creds.clone();
    apply_tokens(&mut next, tokens);
    Ok(next)
}

async fn exchange_code(
    provider: &OAuthProvider,
    config: &ClientConfig,
    code: &str,
    redirect_uri: &str,
    verifier: &str,
) -> Result<TokenResponse, TokenError> {
    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("client_id", &config.client_id),
        ("code_verifier", verifier),
    ];
    if let Some(secret) = &config.client_secret {
        form.push(("client_secret", secret));
    }
    post_token(provider.token_url, &form).await
}

// ---------------------------------------------------------------------------------------------
// Keeping the access token fresh
// ---------------------------------------------------------------------------------------------

fn expiring(expires_at: Option<i64>, now: i64) -> bool {
    match expires_at {
        Some(at) => at - now < REFRESH_MARGIN_SECS,
        None => true,
    }
}

/// Keychain access can block (unlock prompts), so it runs on the blocking pool.
async fn load_async(account_id: &str) -> Result<Option<ProviderCredentials>, String> {
    let id = account_id.to_string();
    blocking::run(move || load_credentials(&id)).await
}

async fn store_async(creds: ProviderCredentials) -> Result<(), String> {
    blocking::run(move || store_credentials(&creds)).await
}

static REFRESH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn reconnect_error(provider: &str) -> String {
    format!("{NEEDS_RECONNECT}: {provider} sign-in expired or was revoked. Reconnect the account.")
}

/// Credentials with a usable access token.
///
/// - Non-OAuth accounts are returned as stored.
/// - With `rejected_token` set (the server answered 401 for it), the token is refreshed unless
///   another request already replaced it.
/// - Otherwise the token is refreshed only when it is about to expire.
pub async fn fresh_credentials(
    app: &AppHandle,
    account_id: &str,
    rejected_token: Option<&str>,
) -> Result<ProviderCredentials, String> {
    let creds = load_async(account_id).await?.ok_or_else(|| "This account is not connected".to_string())?;
    if creds.auth_kind.as_deref() != Some("oauth") {
        return Ok(creds);
    }
    if creds.needs_reconnect {
        return Err(reconnect_error(&creds.provider));
    }

    let _guard = REFRESH_LOCK.lock().await;
    let creds = load_async(account_id).await?.ok_or_else(|| "This account is not connected".to_string())?;
    if creds.needs_reconnect {
        return Err(reconnect_error(&creds.provider));
    }
    let stale = match rejected_token {
        Some(rejected) => creds.access_token.as_deref() == Some(rejected),
        None => creds.access_token.is_none() || expiring(creds.expires_at, now_secs()),
    };
    if !stale {
        return Ok(creds);
    }

    let provider = provider_by_name(&creds.provider).ok_or_else(|| format!("{} does not use OAuth", creds.provider))?;
    let config = client_config_for(app, provider).ok_or_else(|| {
        format!("{} sign-in is not configured. Set {}_CLIENT_ID (see docs/cloud-accounts.md).", provider.name, provider.env_prefix)
    })?;
    match refresh_with(&creds, &config, provider.token_url).await {
        Ok(next) => {
            store_async(next.clone()).await?;
            Ok(next)
        }
        Err(TokenError::Permanent(detail)) => {
            let mut flagged = creds.clone();
            flagged.needs_reconnect = true;
            flagged.access_token = None;
            let _ = store_async(flagged).await;
            eprintln!("cloud oauth: {} refresh rejected: {detail}", provider.name);
            Err(reconnect_error(provider.name))
        }
        Err(TokenError::Transient(detail)) => Err(format!("Could not refresh the {} sign-in: {detail}", provider.name)),
    }
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct OAuthState {
    cancel: Arc<Notify>,
    active: parking_lot::Mutex<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthProviderStatus {
    pub provider: String,
    pub configured: bool,
    pub env_var: String,
    pub redirect_uri_example: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthConnectResult {
    pub account_id: String,
    pub provider: String,
}

#[tauri::command]
pub async fn cloud_oauth_providers(app: AppHandle) -> Result<Vec<OAuthProviderStatus>, String> {
    // Reads `cloud_oauth.json`, so keep it off the UI thread.
    blocking::run_infallible(move || providers_status(&app)).await
}

fn providers_status(app: &AppHandle) -> Vec<OAuthProviderStatus> {
    PROVIDERS
        .iter()
        .map(|p| {
            let config = client_config_for(app, p);
            let port = config.as_ref().and_then(|c| c.redirect_port).unwrap_or(p.default_port);
            OAuthProviderStatus {
                provider: p.name.to_string(),
                configured: config.is_some(),
                env_var: format!("{}_CLIENT_ID", p.env_prefix),
                redirect_uri_example: format!(
                    "http://{}{}{CALLBACK_PATH}",
                    p.redirect_host,
                    if port == 0 { String::new() } else { format!(":{port}") }
                ),
            }
        })
        .collect()
}

#[tauri::command]
pub fn cloud_oauth_cancel(state: State<'_, OAuthState>) {
    state.cancel.notify_waiters();
}

/// Store the OAuth client the sign-in dialog collected. The secret is written to the app data folder and is not returned.
#[tauri::command]
pub async fn cloud_oauth_save_client(
    app: AppHandle,
    provider: String,
    client_id: String,
    client_secret: Option<String>,
) -> Result<(), String> {
    blocking::run(move || {
        let provider = provider_by_name(&provider).ok_or_else(|| format!("{provider} does not support OAuth sign-in"))?;
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        save_client_config(&dir, provider, &client_id, client_secret.as_deref())
    })
    .await
}

/// The sign-in page must be one of the provider's own hosts; the browser is never pointed anywhere else.
fn is_provider_url(url: &Url) -> bool {
    use crate::cloud_http::is_provider_api_url;
    is_provider_api_url(url)
}

fn open_in_browser(url: &Url) -> Result<(), String> {
    if !is_provider_url(url) {
        return Err("Refusing to open a sign-in page outside the provider's hosts".into());
    }
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg(url.as_str()).status();
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url.as_str()])
        .status();
    #[cfg(all(unix, not(target_os = "macos")))]
    let status = std::process::Command::new("xdg-open").arg(url.as_str()).status();
    match status {
        Ok(s) if s.success() => Ok(()),
        _ => Err("Could not open your browser. Open the sign-in page manually or use an access token instead.".into()),
    }
}

/// Run the browser sign-in for a provider and store the tokens in the keychain.
#[tauri::command]
pub async fn cloud_oauth_connect(
    provider: String,
    app: AppHandle,
    state: State<'_, OAuthState>,
) -> Result<OAuthConnectResult, String> {
    let provider = provider_by_name(&provider).ok_or_else(|| format!("{provider} does not support OAuth sign-in"))?;
    let config = client_config_for(&app, provider).ok_or_else(|| {
        format!(
            "{} sign-in is not configured. Enter the client ID in the sign-in dialog, or set {}_CLIENT_ID.",
            provider.name, provider.env_prefix
        )
    })?;
    if provider.name == "Google Drive" && config.client_secret.is_none() {
        return Err("Google sign-in needs the Desktop client secret as well as the client ID.".into());
    }

    {
        let mut active = state.active.lock();
        if *active {
            return Err("A sign-in is already in progress".into());
        }
        *active = true;
    }
    let outcome = run_sign_in(provider, &config, &state).await;
    *state.active.lock() = false;
    outcome
}

async fn run_sign_in(
    provider: &'static OAuthProvider,
    config: &ClientConfig,
    state: &OAuthState,
) -> Result<OAuthConnectResult, String> {
    let port = config.redirect_port.unwrap_or(provider.default_port);
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("Could not listen for the sign-in redirect on port {port}: {e}"))?;
    let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
    let redirect_uri = format!("http://{}:{bound}{CALLBACK_PATH}", provider.redirect_host);

    let verifier = random_token(48);
    let csrf_state = random_token(24);
    let url = build_auth_url(provider, &config.client_id, &redirect_uri, &csrf_state, &pkce_challenge(&verifier))?;
    open_in_browser(&url)?;

    let code = wait_for_callback(listener, &csrf_state, state.cancel.clone(), SIGN_IN_TIMEOUT).await?;
    let tokens = exchange_code(provider, config, &code, &redirect_uri, &verifier)
        .await
        .map_err(|e| match e {
            TokenError::Permanent(m) | TokenError::Transient(m) => format!("Could not finish signing in to {}: {m}", provider.name),
        })?;

    if tokens.refresh_token.as_deref().map(str::is_empty).unwrap_or(true) {
        return Err(format!(
            "{} did not return a refresh token, so the account would expire within an hour. Remove CloudBreak from your {} account permissions and sign in again.",
            provider.name, provider.name
        ));
    }

    let existing = load_async(provider.account_id).await.ok().flatten();
    let mut creds = ProviderCredentials {
        account_id: provider.account_id.to_string(),
        provider: provider.name.to_string(),
        auth_kind: Some("oauth".into()),
        access_token: None,
        refresh_token: None,
        expires_at: None,
        client_id: Some(config.client_id.clone()),
        needs_reconnect: false,
        has_secret: false,
        username: None,
        password: None,
        endpoint: existing
            .and_then(|c| c.endpoint)
            .or_else(|| Some(provider.endpoint.to_string())),
        updated_at: chrono::Utc::now().to_rfc3339(),
    };
    apply_tokens(&mut creds, tokens);
    store_async(creds.clone()).await?;
    Ok(OAuthConnectResult { account_id: creds.account_id, provider: creds.provider })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn google() -> &'static OAuthProvider {
        provider_by_name("Google Drive").unwrap()
    }

    fn base_creds() -> ProviderCredentials {
        ProviderCredentials {
            account_id: "gdrive".into(),
            provider: "Google Drive".into(),
            auth_kind: Some("oauth".into()),
            access_token: Some("old-access".into()),
            refresh_token: Some("old-refresh".into()),
            expires_at: Some(10),
            client_id: Some("cid".into()),
            needs_reconnect: false,
            has_secret: false,
            username: None,
            password: None,
            endpoint: None,
            updated_at: "x".into(),
        }
    }

    fn config() -> ClientConfig {
        ClientConfig { client_id: "cid".into(), client_secret: Some("shh".into()), redirect_port: None }
    }

    /// One-shot HTTP server that records the request and answers with a canned response.
    async fn mock_server(status: &str, body: &str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/token", listener.local_addr().unwrap());
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let handle = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut received = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = stream.read(&mut buf).await.unwrap();
                received.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&received).to_string();
                if let Some(split) = text.find("\r\n\r\n") {
                    let length = text
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
                        .unwrap_or(0);
                    if received.len() >= split + 4 + length {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.ok();
            // Drain anything still in flight so closing never turns into a connection reset.
            let _ = tokio::time::timeout(Duration::from_millis(500), async {
                let mut sink = [0u8; 1024];
                while stream.read(&mut sink).await.map(|n| n > 0).unwrap_or(false) {}
            })
            .await;
            String::from_utf8_lossy(&received).to_string()
        });
        (url, handle)
    }

    #[test]
    fn pkce_challenge_matches_rfc_7636_vector() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn auth_url_carries_pkce_state_and_provider_params() {
        let url = build_auth_url(google(), "cid", "http://127.0.0.1:5555/callback", "st", "chal").unwrap();
        let q: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(url.host_str(), Some("accounts.google.com"));
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["code_challenge"], "chal");
        assert_eq!(q["state"], "st");
        assert_eq!(q["access_type"], "offline");
        assert_eq!(q["redirect_uri"], "http://127.0.0.1:5555/callback");
        assert!(!url.as_str().contains("client_secret"));
    }

    #[test]
    fn every_oauth_endpoint_is_on_the_host_allowlist() {
        for p in PROVIDERS {
            for (what, raw) in [("auth", p.auth_url), ("token", p.token_url), ("api", p.endpoint)] {
                let url = Url::parse(raw).unwrap();
                assert!(crate::cloud_http::is_provider_api_url(&url), "{} {what} url", p.name);
            }
        }
    }

    #[test]
    fn callback_parsing_checks_state_and_path() {
        assert_eq!(parse_callback("GET /callback?code=abc&state=s1 HTTP/1.1", "s1"), CallbackOutcome::Code("abc".into()));
        assert_eq!(parse_callback("GET /callback?code=abc&state=other HTTP/1.1", "s1"), CallbackOutcome::Ignore);
        assert_eq!(parse_callback("GET /favicon.ico HTTP/1.1", "s1"), CallbackOutcome::Ignore);
        assert_eq!(parse_callback("POST /callback?code=abc&state=s1 HTTP/1.1", "s1"), CallbackOutcome::Ignore);
        assert_eq!(parse_callback("GET /callback?state=s1 HTTP/1.1", "s1"), CallbackOutcome::Ignore);
        assert_eq!(
            parse_callback("GET /callback?error=access_denied&state=s1 HTTP/1.1", "s1"),
            CallbackOutcome::ProviderError("access_denied".into())
        );
    }

    #[tokio::test]
    async fn loopback_listener_returns_the_code_after_ignoring_stray_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let waiter = tokio::spawn(wait_for_callback(listener, "good", Arc::new(Notify::new()), Duration::from_secs(5)));
        for target in ["/favicon.ico", "/callback?code=evil&state=bad", "/callback?code=real&state=good"] {
            let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream.write_all(format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
            let mut sink = Vec::new();
            let _ = stream.read_to_end(&mut sink).await;
        }
        assert_eq!(waiter.await.unwrap().unwrap(), "real");
    }

    #[tokio::test]
    async fn loopback_listener_can_be_cancelled_and_times_out() {
        let cancel = Arc::new(Notify::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let waiter = tokio::spawn(wait_for_callback(listener, "s", cancel.clone(), Duration::from_secs(5)));
        tokio::time::sleep(Duration::from_millis(50)).await;
        cancel.notify_waiters();
        assert!(waiter.await.unwrap().unwrap_err().contains("cancelled"));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let err = wait_for_callback(listener, "s", Arc::new(Notify::new()), Duration::from_millis(50)).await.unwrap_err();
        assert!(err.contains("timed out"));
    }

    #[test]
    fn expiry_check_refreshes_inside_the_margin() {
        assert!(expiring(None, 1_000));
        assert!(expiring(Some(1_000 + REFRESH_MARGIN_SECS - 1), 1_000));
        assert!(!expiring(Some(1_000 + REFRESH_MARGIN_SECS + 1), 1_000));
        assert!(expiring(Some(900), 1_000));
    }

    #[test]
    fn client_config_resolution_order_and_missing_id() {
        let dir = std::env::temp_dir().join(format!("cb-oauth-{}", random_token(6)));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("cloud_oauth.json"),
            r#"{"google":{"clientId":"file-id","clientSecret":"file-secret","redirectPort":4242}}"#,
        )
        .unwrap();
        let none = |_: &str| None;
        let cfg = resolve_client_config(google(), Some(&dir), &none).unwrap();
        assert_eq!(cfg, ClientConfig { client_id: "file-id".into(), client_secret: Some("file-secret".into()), redirect_port: Some(4242) });

        let env = |key: &str| (key == "CLOUDBREAK_GOOGLE_CLIENT_ID").then(|| "env-id".to_string());
        assert_eq!(resolve_client_config(google(), Some(&dir), &env).unwrap().client_id, "env-id");

        assert!(resolve_client_config(provider_by_name("Dropbox").unwrap(), Some(&dir), &none).is_none());
        assert!(resolve_client_config(google(), None, &none).is_none());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn saved_google_client_is_read_back_and_bad_ids_are_refused() {
        let dir = std::env::temp_dir().join(format!("cb-oauth-save-{}", random_token(6)));
        let google = google();
        assert!(save_client_config(&dir, google, "not-a-google-id", Some("secret")).is_err());
        assert!(save_client_config(&dir, google, "123.apps.googleusercontent.com", None).is_err());
        save_client_config(
            &dir,
            google,
            "1234567890-abcdef.apps.googleusercontent.com",
            Some("desktop-secret"),
        )
        .unwrap();
        let none = |_: &str| None;
        let cfg = resolve_client_config(google, Some(&dir), &none).unwrap();
        assert_eq!(cfg.client_id, "1234567890-abcdef.apps.googleusercontent.com");
        assert_eq!(cfg.client_secret.as_deref(), Some("desktop-secret"));
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn refresh_updates_the_access_token_and_keeps_the_refresh_token() {
        let (url, server) = mock_server("200 OK", r#"{"access_token":"new-access","expires_in":3599,"token_type":"Bearer"}"#).await;
        let before = now_secs();
        let next = refresh_with(&base_creds(), &config(), &url).await.unwrap();
        assert_eq!(next.access_token.as_deref(), Some("new-access"));
        assert_eq!(next.refresh_token.as_deref(), Some("old-refresh"));
        assert!(next.expires_at.unwrap() >= before + 3599);
        let request = server.await.unwrap();
        assert!(request.contains("grant_type=refresh_token"));
        assert!(request.contains("refresh_token=old-refresh"));
        assert!(request.contains("client_id=cid"));
        assert!(request.contains("client_secret=shh"));
    }

    #[tokio::test]
    async fn refresh_stores_a_rotated_refresh_token() {
        let (url, _server) = mock_server("200 OK", r#"{"access_token":"a2","refresh_token":"rotated","expires_in":60}"#).await;
        let next = refresh_with(&base_creds(), &config(), &url).await.unwrap();
        assert_eq!(next.refresh_token.as_deref(), Some("rotated"));
    }

    #[tokio::test]
    async fn revoked_grants_are_permanent_and_outages_are_transient() {
        let (url, _s) = mock_server("400 Bad Request", r#"{"error":"invalid_grant"}"#).await;
        match refresh_with(&base_creds(), &config(), &url).await {
            Err(TokenError::Permanent(m)) => assert!(m.contains("invalid_grant")),
            other => panic!("expected permanent error, got {other:?}"),
        }
        let (url, _s) = mock_server("503 Service Unavailable", "down").await;
        assert!(matches!(refresh_with(&base_creds(), &config(), &url).await, Err(TokenError::Transient(_))));
        let (url, _s) = mock_server("429 Too Many Requests", "{}").await;
        assert!(matches!(refresh_with(&base_creds(), &config(), &url).await, Err(TokenError::Transient(_))));
        assert!(matches!(
            refresh_with(&base_creds(), &config(), "http://127.0.0.1:1/token").await,
            Err(TokenError::Transient(_))
        ));
        let mut no_refresh = base_creds();
        no_refresh.refresh_token = None;
        assert!(matches!(refresh_with(&no_refresh, &config(), "http://127.0.0.1:1/").await, Err(TokenError::Permanent(_))));
    }
}
