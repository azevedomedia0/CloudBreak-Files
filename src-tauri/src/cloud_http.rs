//! Proxy for cloud provider API calls from the desktop shell (browser CORS does not apply here).
//!
//! The web view is a large trust boundary, so this is not a general HTTP client. A request is
//! refused unless all of the following hold:
//! - the URL is `https` with a domain name (no IP literals, no embedded credentials);
//! - the host is a known provider API host (Google, Dropbox, Microsoft, MEGA) or a Nextcloud host
//!   the user approved in a native dialog (`cloud_approve_host`);
//! - the host resolves only to public addresses (loopback, private, link-local, CGNAT and other
//!   special-use ranges are refused at connect time, which also covers DNS rebinding);
//! - every redirect hop passes the same checks (a Nextcloud host may only redirect to itself).
//!
//! Request bodies, response bodies and total time are capped.
//!
//! A request that names an `accountId` also gets that account's saved credentials attached here.
//! OAuth tokens are refreshed shortly before they expire and once more after a 401, so the web view
//! never holds a token (see `cloud_oauth`). Byte transfers (`cloud_transfer`) reuse `start`, so they
//! pass the same checks.

use crate::cloud_oauth::fresh_credentials;
use crate::credentials_store::ProviderCredentials;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_HEADERS: usize = 64;
const MAX_HEADER_VALUE_BYTES: usize = 16 * 1024;
const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Upper bound for any request; a destination can only shorten it (see `destination_timeout`).
const TOTAL_TIMEOUT: Duration = Duration::from_secs(60);
/// Google, Dropbox and Microsoft answer API calls quickly, so a stall there is an outage.
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(30);
/// Self-hosted servers (Nextcloud) can be slow on large folder listings.
const APPROVED_HOST_TIMEOUT: Duration = Duration::from_secs(60);
const HOSTS_FILE: &str = "cloud_hosts.json";

/// Hosts the first request of a provider call may go to (the host itself or any subdomain).
const PROVIDER_API_SUFFIXES: &[&str] = &[
    "googleapis.com",
    "google.com",
    "dropboxapi.com",
    "dropbox.com",
    "graph.microsoft.com",
    "login.microsoftonline.com",
    // OneDrive upload sessions hand out a pre-authenticated URL on one of these hosts, and the
    // first request to it is a direct PUT, so they must be valid first hops.
    "onedrive.com",
    "sharepoint.com",
    "1drv.com",
];

/// Extra hosts a provider API may redirect to (download CDNs). Never valid as a first hop.
const PROVIDER_REDIRECT_SUFFIXES: &[&str] = &[
    "googleusercontent.com",
    "dropboxusercontent.com",
    "microsoftpersonalcontent.com",
    "livefilestore.com",
    "1drv.ms",
];

/// Headers the web view may not set: they would break routing or smuggle requests.
const FORBIDDEN_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "upgrade",
    "te",
    "trailer",
    "expect",
    "proxy-authorization",
    "proxy-connection",
];

#[derive(Debug, Deserialize)]
pub struct CloudHttpRequest {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body: Option<String>,
    /// Attach this saved account's credentials (OAuth tokens are refreshed in Rust).
    #[serde(default, rename = "accountId")]
    pub account_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CloudHttpResponse {
    pub status: u16,
    pub body: String,
    pub headers: HashMap<String, String>,
}

/// Limits and switches for one request. `Policy::production()` is what the command uses; tests
/// loosen individual fields to talk to a local mock server.
#[derive(Debug, Clone)]
pub struct Policy {
    require_https: bool,
    allow_ip_literals: bool,
    block_private_addresses: bool,
    max_request_body: usize,
    max_response_body: usize,
    total_timeout: Duration,
}

impl Policy {
    pub fn production() -> Self {
        Self {
            require_https: true,
            allow_ip_literals: false,
            block_private_addresses: true,
            max_request_body: MAX_REQUEST_BODY_BYTES,
            max_response_body: MAX_RESPONSE_BODY_BYTES,
            total_timeout: TOTAL_TIMEOUT,
        }
    }
}

/// Where a request is allowed to go, decided from its first URL.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Destination {
    Provider,
    ApprovedHost(String),
}

/// How long to wait for this kind of destination, before the policy's own cap is applied.
fn destination_timeout(destination: &Destination) -> Duration {
    match destination {
        Destination::Provider => PROVIDER_TIMEOUT,
        Destination::ApprovedHost(_) => APPROVED_HOST_TIMEOUT,
    }
}

fn host_matches_suffix(host: &str, suffix: &str) -> bool {
    host == suffix || host.strip_suffix(suffix).is_some_and(|rest| rest.ends_with('.'))
}

fn is_provider_api_host(host: &str) -> bool {
    PROVIDER_API_SUFFIXES.iter().any(|s| host_matches_suffix(host, s))
}

/// True when `url` is an https URL on one of the provider API hosts. Used to check the sign-in page before the browser opens it.
pub fn is_provider_api_url(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.domain().is_some_and(|d| is_provider_api_host(&d.trim_end_matches('.').to_ascii_lowercase()))
}

fn is_provider_redirect_host(host: &str) -> bool {
    is_provider_api_host(host) || PROVIDER_REDIRECT_SUFFIXES.iter().any(|s| host_matches_suffix(host, s))
}

/// Lower-case domain name with any trailing dot removed. IP literals (including the odd decimal
/// and hex spellings, which the URL parser normalises) are refused unless the policy allows them.
fn url_host(url: &reqwest::Url, policy: &Policy) -> Result<String, String> {
    if let Some(domain) = url.domain() {
        return Ok(domain.trim_end_matches('.').to_ascii_lowercase());
    }
    match url.host_str() {
        Some(h) if policy.allow_ip_literals => Ok(h.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase()),
        Some(_) => Err("Cloud requests must use a host name, not an IP address".into()),
        None => Err("The URL has no host".into()),
    }
}

fn check_url_shape(url: &reqwest::Url, policy: &Policy) -> Result<String, String> {
    if policy.require_https && url.scheme() != "https" {
        return Err("Cloud requests must use https".into());
    }
    if !policy.require_https && url.scheme() != "https" && url.scheme() != "http" {
        return Err("Unsupported URL scheme".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("URLs with embedded credentials are not allowed".into());
    }
    url_host(url, policy)
}

fn classify(
    url: &reqwest::Url,
    approved: &HashSet<String>,
    policy: &Policy,
) -> Result<Destination, String> {
    let host = check_url_shape(url, policy)?;
    if is_provider_api_host(&host) {
        return Ok(Destination::Provider);
    }
    if approved.contains(&host) {
        return Ok(Destination::ApprovedHost(host));
    }
    Err(format!(
        "{host} is not a known cloud provider host. Nextcloud servers must be approved when the account is added."
    ))
}

fn check_redirect(
    from: &Destination,
    target: &reqwest::Url,
    policy: &Policy,
) -> Result<(), String> {
    let host = check_url_shape(target, policy)?;
    let ok = match from {
        Destination::Provider => is_provider_redirect_host(&host),
        Destination::ApprovedHost(origin) => &host == origin,
    };
    if ok {
        Ok(())
    } else {
        Err(format!("Redirect to {host} was blocked"))
    }
}

/// True only for globally routable addresses. Everything that points at the local machine or
/// network (including IPv4 addresses wrapped in IPv6) is refused.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || a == 0
        || (a == 100 && (64..=127).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 240)
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_public_v4(v4);
    }
    let seg = ip.segments();
    // NAT64 well-known prefix 64:ff9b::/96 embeds an IPv4 address.
    if seg[0] == 0x0064 && seg[1] == 0xff9b && seg[2..6].iter().all(|s| *s == 0) {
        let [a, b] = seg[6].to_be_bytes();
        let [c, d] = seg[7].to_be_bytes();
        return is_public_v4(Ipv4Addr::new(a, b, c, d));
    }
    !(ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_multicast()
        || (seg[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
        || (seg[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
        || (seg[0] & 0xffc0) == 0xfec0 // deprecated site-local fec0::/10
        || (seg[0] == 0x2001 && seg[1] == 0x0db8)) // documentation
}

/// Refuses any host that resolves to a non-public address, at connect time for every hop.
struct PublicOnlyResolver;

impl reqwest::dns::Resolve for PublicOnlyResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "host did not resolve",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            if addrs.iter().any(|a| !is_public_ip(a.ip())) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "host resolves to a private or local address",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// `reqwest` hides the reason (e.g. a blocked redirect) in the error's source chain.
fn error_chain(err: &dyn std::error::Error) -> String {
    let mut out = err.to_string();
    let mut source = err.source();
    while let Some(inner) = source {
        out.push_str(": ");
        out.push_str(&inner.to_string());
        source = inner.source();
    }
    out
}

fn build_method(method: &str) -> Result<reqwest::Method, String> {
    match method.to_ascii_uppercase().as_str() {
        "GET" => Ok(reqwest::Method::GET),
        "POST" => Ok(reqwest::Method::POST),
        "PUT" => Ok(reqwest::Method::PUT),
        "PATCH" => Ok(reqwest::Method::PATCH),
        "DELETE" => Ok(reqwest::Method::DELETE),
        webdav @ ("PROPFIND" | "MKCOL" | "MOVE") => {
            reqwest::Method::from_bytes(webdav.as_bytes()).map_err(|_| "Invalid WebDAV method".to_string())
        }
        other => Err(format!("Unsupported HTTP method: {other}")),
    }
}

fn check_headers(headers: &HashMap<String, String>) -> Result<(), String> {
    if headers.len() > MAX_HEADERS {
        return Err("Too many request headers".into());
    }
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if FORBIDDEN_HEADERS.contains(&lower.as_str()) || lower.starts_with("proxy-") {
            return Err(format!("The {name} header cannot be set"));
        }
        if value.len() > MAX_HEADER_VALUE_BYTES {
            return Err(format!("The {name} header is too large"));
        }
    }
    Ok(())
}

/// A request after the web view's input has been parsed: bytes for the body and an optional
/// `Authorization` value that Rust (not the web view) chose.
#[derive(Debug, Clone)]
pub struct Outgoing {
    pub method: String,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub body: Option<Vec<u8>>,
    pub authorization: Option<String>,
}

impl From<CloudHttpRequest> for Outgoing {
    fn from(req: CloudHttpRequest) -> Self {
        Outgoing {
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: req.body.map(String::into_bytes),
            authorization: None,
        }
    }
}

/// Check and send one request. Returns once the response headers arrive; the body is still unread
/// so callers can cap it (`read_capped`) or stream it to disk.
async fn start(
    out: &Outgoing,
    approved: &HashSet<String>,
    policy: &Policy,
) -> Result<reqwest::Response, String> {
    let method = build_method(&out.method)?;
    check_headers(&out.headers)?;
    if out.body.as_ref().is_some_and(|b| b.len() > policy.max_request_body) {
        return Err("Request body is too large".into());
    }
    let url = reqwest::Url::parse(&out.url).map_err(|_| "Invalid URL".to_string())?;
    let destination = classify(&url, approved, policy)?;
    let timeout = policy.total_timeout.min(destination_timeout(&destination));

    let redirect_from = destination.clone();
    let redirect_policy = policy.clone();
    let redirects = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("Too many redirects");
        }
        match check_redirect(&redirect_from, attempt.url(), &redirect_policy) {
            Ok(()) => attempt.follow(),
            Err(msg) => attempt.error(msg),
        }
    });

    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(timeout)
        .redirect(redirects);
    if policy.block_private_addresses {
        builder = builder.dns_resolver(std::sync::Arc::new(PublicOnlyResolver));
    }
    let client = builder.build().map_err(|e| format!("HTTP client error: {e}"))?;

    let mut request = client.request(method, url);
    for (key, value) in &out.headers {
        if out.authorization.is_some() && key.eq_ignore_ascii_case("authorization") {
            continue;
        }
        request = request.header(key, value);
    }
    if let Some(value) = &out.authorization {
        request = request.header("Authorization", value);
    }
    if let Some(body) = &out.body {
        request = request.body(body.clone());
    }
    request.send().await.map_err(|e| format!("Request failed: {}", error_chain(&e)))
}

pub fn response_headers(response: &reqwest::Response) -> HashMap<String, String> {
    let mut headers = HashMap::new();
    for (key, value) in response.headers() {
        if let Ok(v) = value.to_str() {
            headers.insert(key.to_string(), v.to_string());
        }
    }
    headers
}

/// Read a response body into text, refusing anything over the policy's size cap.
async fn read_capped(mut response: reqwest::Response, policy: &Policy) -> Result<CloudHttpResponse, String> {
    let status = response.status().as_u16();
    let headers = response_headers(&response);
    if response
        .content_length()
        .is_some_and(|len| len > policy.max_response_body as u64)
    {
        return Err("Response is too large".to_string());
    }
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Failed to read body: {e}"))?
    {
        if bytes.len() + chunk.len() > policy.max_response_body {
            return Err("Response is too large".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(CloudHttpResponse {
        status,
        body: String::from_utf8_lossy(&bytes).into_owned(),
        headers,
    })
}

async fn execute(
    req: CloudHttpRequest,
    approved: &HashSet<String>,
    policy: &Policy,
) -> Result<CloudHttpResponse, String> {
    let out = Outgoing::from(req);
    let fut = async {
        let response = start(&out, approved, policy).await?;
        read_capped(response, policy).await
    };
    tokio::time::timeout(policy.total_timeout, fut)
        .await
        .map_err(|_| "Request timed out".to_string())?
}

/// The `Authorization` value for saved credentials, or None when there is nothing to attach.
pub fn authorization_value(creds: &ProviderCredentials) -> Option<String> {
    let bearer = creds.access_token.as_deref().filter(|t| !t.trim().is_empty());
    match creds.auth_kind.as_deref() {
        Some("oauth") | Some("token") => bearer.map(|t| format!("Bearer {}", t.trim())),
        Some("password") => basic_authorization(creds),
        _ => bearer.map(|t| format!("Bearer {}", t.trim())).or_else(|| basic_authorization(creds)),
    }
}

fn basic_authorization(creds: &ProviderCredentials) -> Option<String> {
    let user = creds.username.as_deref()?.trim();
    let pass = creds.password.as_deref().filter(|p| !p.trim().is_empty())?;
    let raw = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{}", pass.trim()));
    Some(format!("Basic {raw}"))
}

/// Send a request for a saved account. Credentials are attached here; a 401 on an OAuth account
/// triggers one token refresh and one retry. The caller reads (or streams) the body.
pub async fn send_for_account(
    app: &AppHandle,
    approved: &HashSet<String>,
    mut out: Outgoing,
    account_id: &str,
    policy: &Policy,
) -> Result<reqwest::Response, String> {
    let mut creds = fresh_credentials(app, account_id, None).await?;
    let mut attempts = 0;
    loop {
        attempts += 1;
        out.authorization = authorization_value(&creds);
        let used_token = creds.access_token.clone();
        let response = start(&out, approved, policy).await?;
        if response.status().as_u16() == 401 && creds.auth_kind.as_deref() == Some("oauth") && attempts == 1 {
            creds = fresh_credentials(app, account_id, used_token.as_deref()).await?;
            continue;
        }
        return Ok(response);
    }
}

/// Send for an account when `account_id` is given, otherwise as is (a pre-authenticated URL).
pub async fn send_outgoing(
    app: &AppHandle,
    approved: &HashSet<String>,
    out: Outgoing,
    account_id: Option<&str>,
    policy: &Policy,
) -> Result<reqwest::Response, String> {
    match account_id {
        Some(id) => send_for_account(app, approved, out, id, policy).await,
        None => start(&out, approved, policy).await,
    }
}

impl Policy {
    /// For one upload chunk: bigger bodies and more time than a JSON call.
    pub fn for_chunk() -> Self {
        Self { total_timeout: Duration::from_secs(300), ..Self::production() }
    }

    /// For a streamed download: the body goes to disk, so only the connection is time-limited here.
    pub fn for_download() -> Self {
        Self { total_timeout: Duration::from_secs(6 * 60 * 60), ..Self::production() }
    }
}

/// Send a request with an optional account and read the capped text body.
pub async fn execute_for_account(
    app: &AppHandle,
    approved: &HashSet<String>,
    req: CloudHttpRequest,
    policy: &Policy,
) -> Result<CloudHttpResponse, String> {
    let Some(account_id) = req.account_id.clone() else {
        return execute(req, approved, policy).await;
    };
    let out = Outgoing::from(req);
    let fut = async {
        let response = send_for_account(app, approved, out, &account_id, policy).await?;
        read_capped(response, policy).await
    };
    tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| "Request timed out".to_string())?
}

// ---------- user-approved (Nextcloud) hosts ----------

/// Hosts the user approved in a native dialog. Loaded lazily and stored in the app data folder.
#[derive(Default)]
pub struct CloudHosts {
    approved: Mutex<Option<HashSet<String>>>,
}

fn hosts_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Could not find the app data folder: {e}"))?
        .join(HOSTS_FILE))
}

fn load_hosts(file: &Path) -> Result<Option<HashSet<String>>, String> {
    match std::fs::read(file) {
        Ok(bytes) => {
            let list: Vec<String> =
                serde_json::from_slice(&bytes).map_err(|e| format!("Corrupt approved host list: {e}"))?;
            Ok(Some(list.into_iter().map(|h| h.to_ascii_lowercase()).collect()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Could not read the approved host list: {e}")),
    }
}

fn save_hosts(file: &Path, hosts: &HashSet<String>) -> Result<(), String> {
    let mut list: Vec<&String> = hosts.iter().collect();
    list.sort();
    let json = serde_json::to_vec_pretty(&list).map_err(|e| e.to_string())?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("Could not create the app data folder: {e}"))?;
    }
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("Could not save the approved host list: {e}"))?;
    std::fs::rename(&tmp, file).map_err(|e| format!("Could not save the approved host list: {e}"))
}

/// Hosts of Nextcloud accounts that were saved before approvals existed (one-time upgrade seed).
fn nextcloud_hosts_from_credentials(creds: &[crate::credentials_store::ProviderCredentials]) -> HashSet<String> {
    let policy = Policy::production();
    creds
        .iter()
        .filter(|c| c.provider.eq_ignore_ascii_case("nextcloud"))
        .filter_map(|c| c.endpoint.as_deref())
        .filter_map(|e| reqwest::Url::parse(e).ok())
        .filter(|u| u.scheme() == "https")
        .filter_map(|u| url_host(&u, &policy).ok())
        .collect()
}

impl CloudHosts {
    fn with_set<T>(
        &self,
        app: &AppHandle,
        f: impl FnOnce(&mut HashSet<String>, &Path) -> Result<T, String>,
    ) -> Result<T, String> {
        let file = hosts_file(app)?;
        let mut guard = self.approved.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            let loaded = match load_hosts(&file)? {
                Some(set) => set,
                None => {
                    // First launch after upgrade: keep existing Nextcloud accounts working.
                    let creds = crate::credentials_store::credentials_list_blocking().map_err(|e| {
                        format!("Could not read saved accounts to migrate approved hosts: {e}")
                    })?;
                    let seeded = nextcloud_hosts_from_credentials(&creds);
                    save_hosts(&file, &seeded)?;
                    seeded
                }
            };
            *guard = Some(loaded);
        }
        let set = guard.as_mut().expect("initialised above");
        f(set, &file)
    }

    pub fn snapshot(&self, app: &AppHandle) -> Result<HashSet<String>, String> {
        self.with_set(app, |set, _| Ok(set.clone()))
    }
}

/// Proxy cloud API calls from the desktop shell so browser CORS does not block them.
#[tauri::command]
pub async fn cloud_http(
    app: AppHandle,
    hosts: State<'_, CloudHosts>,
    req: CloudHttpRequest,
) -> Result<CloudHttpResponse, String> {
    let approved = hosts.snapshot(&app)?;
    execute_for_account(&app, &approved, req, &Policy::production()).await
}

/// Ask the user (in a native dialog the web view cannot click) before a Nextcloud server is
/// contacted for the first time. Returns `true` when the host is allowed, `false` if declined.
#[tauri::command]
pub async fn cloud_approve_host(
    app: AppHandle,
    hosts: State<'_, CloudHosts>,
    url: String,
) -> Result<bool, String> {
    let policy = Policy::production();
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "Enter a full https:// server address".to_string())?;
    let host = check_url_shape(&parsed, &policy)?;
    if is_provider_api_host(&host) {
        return Ok(true);
    }
    if hosts.snapshot(&app)?.contains(&host) {
        return Ok(true);
    }

    let dialog_app = app.clone();
    let prompt_host = host.clone();
    let allowed = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .message(format!(
                "CloudBreak Files wants to connect to the Nextcloud server \"{prompt_host}\" and send your \
                 Nextcloud username and app password to it.\n\nOnly allow servers you own or trust."
            ))
            .title("Allow Nextcloud server?")
            .buttons(MessageDialogButtons::OkCancelCustom("Allow".into(), "Cancel".into()))
            .blocking_show()
    })
    .await
    .map_err(|e| e.to_string())?;
    if !allowed {
        return Ok(false);
    }
    hosts.with_set(&app, |set, file| {
        set.insert(host);
        save_hosts(file, set)
    })?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn url(s: &str) -> reqwest::Url {
        reqwest::Url::parse(s).unwrap()
    }

    fn approved(hosts: &[&str]) -> HashSet<String> {
        hosts.iter().map(|h| h.to_string()).collect()
    }

    fn prod_classify(s: &str, hosts: &[&str]) -> Result<Destination, String> {
        classify(&url(s), &approved(hosts), &Policy::production())
    }

    #[test]
    fn providers_time_out_sooner_than_self_hosted_servers() {
        let policy = Policy::production();
        let provider = policy.total_timeout.min(destination_timeout(&Destination::Provider));
        let nextcloud = policy
            .total_timeout
            .min(destination_timeout(&Destination::ApprovedHost("cloud.example.org".into())));
        assert_eq!(provider, Duration::from_secs(30));
        assert_eq!(nextcloud, Duration::from_secs(60));
        // A shorter policy cap (tests, future callers) always wins over the destination default.
        let short = Duration::from_millis(600);
        assert_eq!(short.min(destination_timeout(&Destination::Provider)), short);
    }

    #[test]
    fn provider_hosts_are_allowed_over_https() {
        for u in [
            "https://www.googleapis.com/drive/v3/files",
            "https://api.dropboxapi.com/2/files/list_folder",
            "https://graph.microsoft.com/v1.0/me/drive",
            "https://oauth2.googleapis.com/token",
            "https://content.dropboxapi.com/2/files/upload",
            "https://contoso-my.sharepoint.com/_api/v2.0/drives/x/items/y/uploadSession",
            "https://api.onedrive.com/rup/abc",
            "https://login.microsoftonline.com/common/oauth2/v2.0/token",
        ] {
            assert_eq!(prod_classify(u, &[]), Ok(Destination::Provider), "{u}");
        }
    }

    #[test]
    fn plain_http_and_other_schemes_are_refused() {
        assert!(prod_classify("http://www.googleapis.com/drive/v3/files", &[]).is_err());
        assert!(prod_classify("ftp://www.googleapis.com/", &[]).is_err());
        assert!(prod_classify("file:///etc/passwd", &[]).is_err());
    }

    #[test]
    fn lookalike_and_unknown_hosts_are_refused() {
        for u in [
            "https://evil.com/",
            "https://googleapis.com.evil.com/",
            "https://notgoogleapis.com/",
            "https://evil.com/?u=www.googleapis.com",
            "https://www.googleapis.com@evil.com/",
            "https://graph.microsoft.com.evil.com/",
            "https://dropboxapi.com.attacker.example/",
        ] {
            assert!(prod_classify(u, &[]).is_err(), "{u} should be refused");
        }
    }

    #[test]
    fn credentials_in_url_are_refused() {
        assert!(prod_classify("https://user:pw@www.googleapis.com/", &[]).is_err());
        assert!(prod_classify("https://user@www.googleapis.com/", &[]).is_err());
    }

    #[test]
    fn ip_literals_are_refused_even_if_listed_as_approved() {
        for u in [
            "https://127.0.0.1/",
            "https://[::1]/",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.5/",
            "https://192.168.1.1/",
            "https://0x7f000001/",
            "https://2130706433/",
            "https://[::ffff:127.0.0.1]/",
        ] {
            let host = url(u).host_str().unwrap().trim_matches(|c| c == '[' || c == ']').to_string();
            assert!(prod_classify(u, &[host.as_str()]).is_err(), "{u}");
        }
    }

    #[test]
    fn approved_nextcloud_host_is_allowed_only_on_exact_host() {
        let hosts = ["cloud.example.org"];
        assert_eq!(
            prod_classify("https://cloud.example.org/remote.php/dav/files/me", &hosts),
            Ok(Destination::ApprovedHost("cloud.example.org".into()))
        );
        assert_eq!(
            prod_classify("https://CLOUD.example.org./remote.php", &hosts),
            Ok(Destination::ApprovedHost("cloud.example.org".into()))
        );
        assert!(prod_classify("https://other.example.org/", &hosts).is_err());
        assert!(prod_classify("https://x.cloud.example.org/", &hosts).is_err());
        assert!(prod_classify("http://cloud.example.org/", &hosts).is_err());
    }

    #[test]
    fn redirects_are_rechecked() {
        let p = Policy::production();
        let provider = Destination::Provider;
        assert!(check_redirect(&provider, &url("https://lh3.googleusercontent.com/x"), &p).is_ok());
        assert!(check_redirect(&provider, &url("https://www.googleapis.com/y"), &p).is_ok());
        assert!(check_redirect(&provider, &url("http://www.googleapis.com/y"), &p).is_err());
        assert!(check_redirect(&provider, &url("https://169.254.169.254/latest"), &p).is_err());
        assert!(check_redirect(&provider, &url("https://127.0.0.1/"), &p).is_err());
        assert!(check_redirect(&provider, &url("https://localhost/"), &p).is_err());
        assert!(check_redirect(&provider, &url("https://evil.example/"), &p).is_err());

        let nc = Destination::ApprovedHost("cloud.example.org".into());
        assert!(check_redirect(&nc, &url("https://cloud.example.org/login"), &p).is_ok());
        assert!(check_redirect(&nc, &url("https://www.googleapis.com/"), &p).is_err());
        assert!(check_redirect(&nc, &url("https://10.0.0.1/"), &p).is_err());
        // Approved hosts are not valid redirect targets for provider calls.
        assert!(check_redirect(&provider, &url("https://cloud.example.org/"), &p).is_err());
    }

    #[test]
    fn private_and_special_addresses_are_not_public() {
        for ip in [
            "0.0.0.0",
            "10.1.2.3",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.0.1",
            "100.64.0.1",
            "192.0.0.1",
            "198.18.0.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "fe80::1",
            "fc00::1",
            "fd12:3456::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::7f00:1",
            "2001:db8::1",
        ] {
            assert!(!is_public_ip(ip.parse().unwrap()), "{ip} must not be public");
        }
        for ip in ["8.8.8.8", "142.250.80.46", "172.15.0.1", "172.32.0.1", "2606:4700:4700::1111"] {
            assert!(is_public_ip(ip.parse().unwrap()), "{ip} must be public");
        }
    }

    #[test]
    fn forbidden_headers_and_oversized_values_are_refused() {
        let mut h = HashMap::new();
        h.insert("Authorization".to_string(), "Bearer x".to_string());
        assert!(check_headers(&h).is_ok());
        for name in ["Host", "content-length", "Transfer-Encoding", "Proxy-Foo", "Connection"] {
            let mut h = HashMap::new();
            h.insert(name.to_string(), "x".to_string());
            assert!(check_headers(&h).is_err(), "{name}");
        }
        let mut big = HashMap::new();
        big.insert("X-Big".to_string(), "a".repeat(MAX_HEADER_VALUE_BYTES + 1));
        assert!(check_headers(&big).is_err());
    }

    #[test]
    fn mega_is_no_longer_an_allowed_provider_host() {
        assert!(prod_classify("https://g.api.mega.co.nz/cs?id=1", &[]).is_err());
    }

    #[test]
    fn upload_session_hosts_are_valid_first_hops_but_lookalikes_are_not() {
        assert!(prod_classify("https://contoso.sharepoint.com/upload", &[]).is_ok());
        assert!(prod_classify("https://evilsharepoint.com/upload", &[]).is_err());
        assert!(prod_classify("https://sharepoint.com.evil.example/", &[]).is_err());
    }

    fn account_creds(kind: Option<&str>) -> ProviderCredentials {
        ProviderCredentials {
            account_id: "a".into(),
            provider: "Nextcloud".into(),
            auth_kind: kind.map(str::to_string),
            access_token: Some(" tok ".into()),
            refresh_token: None,
            expires_at: None,
            client_id: None,
            needs_reconnect: false,
            has_secret: false,
            username: Some("ann".into()),
            password: Some("pw".into()),
            endpoint: None,
            updated_at: "x".into(),
        }
    }

    #[test]
    fn authorization_follows_the_auth_kind() {
        assert_eq!(authorization_value(&account_creds(Some("oauth"))).as_deref(), Some("Bearer tok"));
        assert_eq!(authorization_value(&account_creds(Some("token"))).as_deref(), Some("Bearer tok"));
        assert_eq!(authorization_value(&account_creds(Some("password"))).as_deref(), Some("Basic YW5uOnB3"));
        assert_eq!(authorization_value(&account_creds(None)).as_deref(), Some("Bearer tok"));
        let mut legacy_nextcloud = account_creds(None);
        legacy_nextcloud.access_token = None;
        assert_eq!(authorization_value(&legacy_nextcloud).as_deref(), Some("Basic YW5uOnB3"));
        let mut empty = account_creds(Some("oauth"));
        empty.access_token = None;
        assert!(authorization_value(&empty).is_none());
    }

    #[test]
    fn webdav_methods_pass_for_transfers() {
        for m in ["MKCOL", "move", "PUT", "DELETE"] {
            assert!(build_method(m).is_ok(), "{m}");
        }
        assert!(build_method("COPY").is_err());
    }

    #[tokio::test]
    async fn rust_chosen_authorization_replaces_a_header_from_the_web_view() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let text = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            sock.write_all(&http_ok(b"ok")).await.unwrap();
            sock.shutdown().await.ok();
            text
        });
        let mut headers = HashMap::new();
        headers.insert("Authorization".to_string(), "Bearer from-webview".to_string());
        let out = Outgoing {
            method: "GET".into(),
            url: format!("http://{addr}/"),
            headers,
            body: None,
            authorization: Some("Bearer from-keychain".into()),
        };
        let host = addr.ip().to_string();
        let response = start(&out, &approved(&[&host]), &local_policy()).await.unwrap();
        assert_eq!(response.status().as_u16(), 200);
        let text = seen.await.unwrap();
        assert!(text.contains("bearer from-keychain"), "{text}");
        assert!(!text.contains("from-webview"), "{text}");
    }

    #[tokio::test]
    async fn redirects_to_unlisted_hosts_are_blocked() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/start", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 1024];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = stream.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&buf[..n]);
            }
            let reply = "HTTP/1.1 302 Found\r\nLocation: https://evil.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            stream.write_all(reply.as_bytes()).await.unwrap();
            stream.shutdown().await.ok();
        });
        let client = build_client(&ApprovedHosts::default(), None, Some(Duration::from_secs(5))).unwrap();
        let err = client.get(&url).send().await.unwrap_err();
        assert!(format!("{err:?}").contains("Redirect blocked"), "{err:?}");
    }

    #[test]
    fn only_known_methods_pass() {
        assert!(build_method("get").is_ok());
        assert!(build_method("PROPFIND").is_ok());
        assert!(build_method("CONNECT").is_err());
        assert!(build_method("TRACE").is_err());
    }

    #[test]
    fn nextcloud_hosts_are_seeded_from_saved_accounts() {
        use crate::credentials_store::ProviderCredentials;
        let make = |provider: &str, endpoint: &str| ProviderCredentials {
            account_id: "a".into(),
            provider: provider.into(),
            auth_kind: None,
            access_token: None,
            refresh_token: None,
            expires_at: None,
            client_id: None,
            needs_reconnect: false,
            has_secret: false,
            username: None,
            password: None,
            endpoint: Some(endpoint.into()),
            updated_at: "now".into(),
        };
        let seeded = nextcloud_hosts_from_credentials(&[
            make("Nextcloud", "https://Cloud.Example.org/remote.php/dav/files/me"),
            make("Nextcloud", "http://insecure.example.org/dav"),
            make("Nextcloud", "https://10.0.0.1/dav"),
            make("Dropbox", "https://evil.example/"),
        ]);
        assert_eq!(seeded, approved(&["cloud.example.org"]));
    }

    #[test]
    fn approved_host_file_round_trips() {
        let dir = std::env::temp_dir().join(format!("cb-hosts-{}", uuid::Uuid::new_v4()));
        let file = dir.join(HOSTS_FILE);
        assert_eq!(load_hosts(&file).unwrap(), None);
        save_hosts(&file, &approved(&["b.example.org", "a.example.org"])).unwrap();
        assert_eq!(load_hosts(&file).unwrap(), Some(approved(&["a.example.org", "b.example.org"])));
        std::fs::write(&file, b"not json").unwrap();
        assert!(load_hosts(&file).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ----- end-to-end tests against a local mock server (loosened policy) -----

    fn local_policy() -> Policy {
        Policy {
            require_https: false,
            allow_ip_literals: true,
            block_private_addresses: false,
            max_request_body: 1024,
            max_response_body: 1024,
            total_timeout: Duration::from_millis(600),
        }
    }

    fn get(url: &str) -> CloudHttpRequest {
        CloudHttpRequest {
            method: "GET".into(),
            url: url.into(),
            headers: HashMap::new(),
            body: None,
            account_id: None,
        }
    }

    async fn serve_once(response: Vec<u8>, delay: Duration) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                tokio::time::sleep(delay).await;
                let _ = sock.write_all(&response).await;
                let _ = sock.shutdown().await;
            }
        });
        (format!("http://{addr}/"), handle)
    }

    fn http_ok(body: &[u8]) -> Vec<u8> {
        let mut out = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
        out.extend_from_slice(body);
        out
    }

    #[tokio::test]
    async fn small_response_is_returned() {
        let (u, _h) = serve_once(http_ok(b"hello"), Duration::ZERO).await;
        let host = url(&u).host_str().unwrap().to_string();
        let res = execute(get(&u), &approved(&[&host]), &local_policy()).await.unwrap();
        assert_eq!(res.status, 200);
        assert_eq!(res.body, "hello");
    }

    #[tokio::test]
    async fn oversized_content_length_is_rejected() {
        let (u, _h) = serve_once(http_ok(&vec![b'a'; 4096]), Duration::ZERO).await;
        let host = url(&u).host_str().unwrap().to_string();
        let err = execute(get(&u), &approved(&[&host]), &local_policy()).await.unwrap_err();
        assert!(err.contains("too large"), "{err}");
    }

    #[tokio::test]
    async fn oversized_streamed_response_is_cut_off() {
        let mut resp = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_vec();
        resp.extend(vec![b'a'; 8192]);
        let (u, _h) = serve_once(resp, Duration::ZERO).await;
        let host = url(&u).host_str().unwrap().to_string();
        let err = execute(get(&u), &approved(&[&host]), &local_policy()).await.unwrap_err();
        assert!(err.contains("too large"), "{err}");
    }

    #[tokio::test]
    async fn slow_server_times_out() {
        let (u, _h) = serve_once(http_ok(b"late"), Duration::from_secs(5)).await;
        let host = url(&u).host_str().unwrap().to_string();
        let err = execute(get(&u), &approved(&[&host]), &local_policy()).await.unwrap_err();
        assert!(err.contains("timed out") || err.contains("Request failed"), "{err}");
    }

    #[tokio::test]
    async fn oversized_request_body_is_rejected_before_connecting() {
        let mut req = get("https://www.googleapis.com/drive/v3/files");
        req.method = "POST".into();
        req.body = Some("a".repeat(2048));
        let err = execute(req, &approved(&[]), &local_policy()).await.unwrap_err();
        assert!(err.contains("too large"), "{err}");
    }

    #[tokio::test]
    async fn redirect_to_metadata_service_is_blocked() {
        let resp = b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
        let (u, _h) = serve_once(resp, Duration::ZERO).await;
        let host = url(&u).host_str().unwrap().to_string();
        let err = execute(get(&u), &approved(&[&host]), &local_policy()).await.unwrap_err();
        assert!(err.contains("Redirect") || err.contains("blocked"), "{err}");
    }

    #[tokio::test]
    async fn redirect_to_other_loopback_port_is_blocked_for_approved_host() {
        let resp = b"HTTP/1.1 302 Found\r\nLocation: http://localhost:9/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
        let (u, _h) = serve_once(resp, Duration::ZERO).await;
        let host = url(&u).host_str().unwrap().to_string();
        let err = execute(get(&u), &approved(&[&host]), &local_policy()).await.unwrap_err();
        assert!(err.contains("Redirect") || err.contains("blocked"), "{err}");
    }

    #[tokio::test]
    async fn production_policy_refuses_loopback_without_connecting() {
        let (u, _h) = serve_once(http_ok(b"secret"), Duration::ZERO).await;
        let host = url(&u).host_str().unwrap().to_string();
        let err = execute(get(&u), &approved(&[&host]), &Policy::production()).await.unwrap_err();
        assert!(err.contains("https") || err.contains("IP address"), "{err}");
    }

    #[tokio::test]
    async fn resolver_refuses_names_that_resolve_to_loopback() {
        // `localhost` is approved (as a malicious webview might try) but resolves to loopback.
        let mut policy = Policy::production();
        policy.total_timeout = Duration::from_secs(5);
        let err = execute(get("https://localhost:9/"), &approved(&["localhost"]), &policy)
            .await
            .unwrap_err();
        assert!(err.contains("private or local address"), "{err}");
    }
}
