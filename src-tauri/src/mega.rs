use crate::credentials_store::{self, ProviderCredentials};
use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes128;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::Hmac;
use num_bigint::BigUint;
use pbkdf2::pbkdf2;
use rand::RngExt;
use serde::Serialize;
use sha2::{Digest, Sha256, Sha512};

const HASHCASH_REPEATS: usize = 262_144;
const HASHCASH_SLOT: usize = 48;
const MAX_ENTRIES: usize = 500;
const MEGA_ACCOUNT_ID: &str = "cloudflare_r2";
const DEFAULT_ENDPOINT: &str = "https://g.api.mega.co.nz/cs";

struct Session {
    sid: String,
    master_key: [u8; 16],
    email: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MegaAccountInfo {
    pub email: String,
    pub display_name: Option<String>,
    pub used_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MegaRemoteEntry {
    pub id: String,
    pub remote_id: String,
    pub name: String,
    pub path: String,
    pub is_folder: bool,
    pub size_bytes: u64,
    pub mime_type: String,
    pub updated_at: String,
}

#[derive(Serialize)]
pub struct MegaSyncResult {
    pub account: MegaAccountInfo,
    pub entries: Vec<MegaRemoteEntry>,
}

fn b64_decode(value: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = value.chars().filter(|c| *c != ',').collect();
    URL_SAFE_NO_PAD
        .decode(cleaned.as_bytes())
        .map_err(|_| "MEGA returned data that could not be decoded.".to_string())
}

fn b64_encode(value: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(value)
}

fn aes_block(key: &[u8; 16], block: &mut [u8; 16], encrypt: bool) {
    let cipher = Aes128::new(key.into());
    if encrypt {
        cipher.encrypt_block(block.into());
    } else {
        cipher.decrypt_block(block.into());
    }
}

fn decrypt_key_bytes(data: &[u8], key: &[u8; 16]) -> Result<Vec<u8>, String> {
    if data.len() % 16 != 0 {
        return Err("MEGA returned a key with an unexpected length.".into());
    }
    let mut out = data.to_vec();
    for chunk in out.chunks_exact_mut(16) {
        let mut block = [0u8; 16];
        block.copy_from_slice(chunk);
        aes_block(key, &mut block, false);
        chunk.copy_from_slice(&block);
    }
    Ok(out)
}

fn encrypt_key_bytes(data: &[u8], key: &[u8; 16]) -> Vec<u8> {
    let mut out = data.to_vec();
    for chunk in out.chunks_exact_mut(16) {
        let mut block = [0u8; 16];
        block.copy_from_slice(chunk);
        aes_block(key, &mut block, true);
        chunk.copy_from_slice(&block);
    }
    out
}

fn cbc_crypt(data: &[u8], key: &[u8; 16], encrypt: bool) -> Vec<u8> {
    let mut out = data.to_vec();
    let mut iv = [0u8; 16];
    for chunk in out.chunks_exact_mut(16) {
        let mut block = [0u8; 16];
        block.copy_from_slice(chunk);
        if encrypt {
            for i in 0..16 {
                block[i] ^= iv[i];
            }
            aes_block(key, &mut block, true);
            iv = block;
            chunk.copy_from_slice(&block);
        } else {
            let cipher_block = block;
            aes_block(key, &mut block, false);
            for i in 0..16 {
                block[i] ^= iv[i];
            }
            iv = cipher_block;
            chunk.copy_from_slice(&block);
        }
    }
    out
}

fn bytes_to_words(data: &[u8]) -> Vec<u32> {
    let mut padded = data.to_vec();
    while padded.len() % 4 != 0 {
        padded.push(0);
    }
    padded
        .chunks_exact(4)
        .map(|chunk| u32::from_be_bytes(chunk.try_into().unwrap()))
        .collect()
}

fn words_to_bytes(words: &[u32]) -> Vec<u8> {
    words.iter().flat_map(|word| word.to_be_bytes()).collect()
}

fn prepare_key_v1(password: &str) -> [u8; 16] {
    let words = bytes_to_words(password.as_bytes());
    let mut pkey = [0x93C467E3u32, 0x7DB0C7A4, 0xD1BE3F81, 0x0152CB56];
    for _ in 0..0x10000 {
        let mut offset = 0;
        while offset < words.len().max(1) {
            let mut key_words = [0u32; 4];
            for i in 0..4 {
                if offset + i < words.len() {
                    key_words[i] = words[offset + i];
                }
            }
            let key: [u8; 16] = words_to_bytes(&key_words).try_into().unwrap();
            let mut block: [u8; 16] = words_to_bytes(&pkey).try_into().unwrap();
            // MEGA's v1 password key uses CBC with a zero IV on each block, which is one AES block.
            pkey_encrypt_block(&key, &mut block);
            pkey = [
                u32::from_be_bytes(block[0..4].try_into().unwrap()),
                u32::from_be_bytes(block[4..8].try_into().unwrap()),
                u32::from_be_bytes(block[8..12].try_into().unwrap()),
                u32::from_be_bytes(block[12..16].try_into().unwrap()),
            ];
            offset += 4;
            if words.is_empty() {
                break;
            }
        }
    }
    words_to_bytes(&pkey).try_into().unwrap()
}

fn pkey_encrypt_block(key: &[u8; 16], block: &mut [u8; 16]) {
    aes_block(key, block, true);
}

fn stringhash(email: &str, key: &[u8; 16]) -> String {
    let words = bytes_to_words(email.as_bytes());
    let mut hash = [0u32; 4];
    for (index, word) in words.iter().enumerate() {
        hash[index % 4] ^= word;
    }
    let mut block = words_to_bytes(&hash);
    for _ in 0..0x4000 {
        block = cbc_crypt(&block, key, true);
    }
    let words = bytes_to_words(&block);
    b64_encode(&words_to_bytes(&[words[0], words[2]]))
}

fn mega_error(code: i64) -> String {
    match code {
        -9 => "MEGA rejected the email or password.".into(),
        -15 => "MEGA rejected the session.".into(),
        -16 => "MEGA has blocked this account.".into(),
        -26 => "MEGA needs the 6-digit authenticator code.".into(),
        other => format!("MEGA returned error {other}."),
    }
}

fn parse_api_body(body: &str) -> Result<serde_json::Value, String> {
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| "MEGA returned data that could not be read.".to_string())?;
    let code = if let Some(code) = value.as_i64() {
        Some(code)
    } else {
        value.as_array().and_then(|items| items.first()).and_then(|item| item.as_i64())
    };
    if let Some(code) = code {
        if code < 0 {
            return Err(mega_error(code));
        }
    }
    if let Some(first) = value.as_array().and_then(|items| items.first()) {
        Ok(first.clone())
    } else {
        Ok(value)
    }
}

fn solve_hashcash(header: &str) -> Result<String, String> {
    let parts: Vec<&str> = header.split(':').collect();
    if parts.len() != 4 || parts[0] != "1" || parts[3].len() != 64 {
        return Err("MEGA sent a hashcash challenge that could not be read.".into());
    }
    let easiness: u32 = parts[1]
        .parse()
        .map_err(|_| "MEGA sent a hashcash challenge that could not be read.".to_string())?;
    if easiness > 255 {
        return Err("MEGA sent a hashcash challenge that could not be read.".into());
    }
    let token = b64_decode(parts[3])?;
    if token.len() != HASHCASH_SLOT {
        return Err("MEGA sent a hashcash token with an unexpected length.".into());
    }
    let base = ((easiness & 63) << 1) + 1;
    let shifts = (easiness >> 6) * 7 + 3;
    let threshold = base << shifts;
    let mut buffer = vec![0u8; 4 + HASHCASH_REPEATS * HASHCASH_SLOT];
    for index in 0..HASHCASH_REPEATS {
        let start = 4 + index * HASHCASH_SLOT;
        buffer[start..start + HASHCASH_SLOT].copy_from_slice(&token);
    }
    loop {
        let mut carry = true;
        for byte in buffer.iter_mut().take(4) {
            if !carry {
                break;
            }
            let (next, overflow) = byte.overflowing_add(1);
            *byte = next;
            carry = overflow;
        }
        if carry {
            return Err("MEGA hashcash ran out of values to try.".into());
        }
        let digest = Sha256::digest(&buffer);
        let value = u32::from_be_bytes(digest[..4].try_into().unwrap());
        if value <= threshold {
            return Ok(format!("1:{}:{}", parts[3], b64_encode(&buffer[..4])));
        }
    }
}

async fn api(
    client: &reqwest::Client,
    endpoint: &str,
    sid: Option<&str>,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let mut id_bytes = [0u8; 4];
    rand::rng().fill(&mut id_bytes);
    let mut url = format!("{endpoint}?id={}", u32::from_le_bytes(id_bytes));
    if let Some(sid) = sid {
        url.push_str("&sid=");
        url.push_str(sid);
    }
    let body = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    let mut hashcash: Option<String> = None;
    for _ in 0..3 {
        let mut request = client
            .post(&url)
            .header("Content-Type", "application/json")
            .body(body.clone());
        if let Some(header) = &hashcash {
            request = request.header("X-Hashcash", header);
        }
        let response = request
            .send()
            .await
            .map_err(|e| format!("Could not reach MEGA: {e}"))?;
        if response.status().as_u16() == 402 {
            let challenge = response
                .headers()
                .get("X-Hashcash")
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| "MEGA asked for hashcash but sent no challenge.".to_string())?
                .to_string();
            hashcash = Some(solve_hashcash(&challenge)?);
            continue;
        }
        if !response.status().is_success() {
            return Err(format!("MEGA returned HTTP {}.", response.status().as_u16()));
        }
        let text = response.text().await.map_err(|e| e.to_string())?;
        return parse_api_body(&text);
    }
    Err("MEGA kept asking for hashcash.".into())
}

fn read_mpi(data: &[u8], offset: &mut usize) -> Result<BigUint, String> {
    if *offset + 2 > data.len() {
        return Err("MEGA returned a private key that could not be read.".into());
    }
    let bits = u16::from_be_bytes([data[*offset], data[*offset + 1]]) as usize;
    let len = bits.div_ceil(8);
    *offset += 2;
    if *offset + len > data.len() {
        return Err("MEGA returned a private key that could not be read.".into());
    }
    let value = BigUint::from_bytes_be(&data[*offset..*offset + len]);
    *offset += len;
    Ok(value)
}

fn session_from_csid(csid: &str, private_key: &[u8]) -> Result<String, String> {
    let mut offset = 0;
    let p = read_mpi(private_key, &mut offset)?;
    let q = read_mpi(private_key, &mut offset)?;
    let d = read_mpi(private_key, &mut offset)?;
    let n = &p * &q;
    let encrypted = BigUint::from_bytes_be(&b64_decode(csid)?[2..]);
    let plain = encrypted.modpow(&d, &n).to_bytes_be();
    if plain.len() < 43 {
        return Err("MEGA sign-in did not return a usable session.".into());
    }
    Ok(b64_encode(&plain[..43]))
}

fn endpoint_of(endpoint: &str) -> Result<String, String> {
    let mut raw = endpoint.trim().trim_end_matches('/').to_string();
    if raw.is_empty() {
        raw = DEFAULT_ENDPOINT.to_string();
    } else if !raw.ends_with("/cs") {
        raw.push_str("/cs");
    }
    let parsed = reqwest::Url::parse(&raw).map_err(|_| "The MEGA endpoint is not a valid URL.".to_string())?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let mega_host = host == "mega.co.nz"
        || host.ends_with(".mega.co.nz")
        || host == "mega.nz"
        || host.ends_with(".mega.nz");
    if parsed.scheme() != "https" || !mega_host {
        return Err("MEGA requests must go to mega.co.nz over HTTPS.".into());
    }
    Ok(raw)
}

async fn login(email: &str, password: &str, mfa: &str, endpoint: &str) -> Result<(reqwest::Client, String, Session), String> {
    let email = email.trim().to_lowercase();
    let password = password.trim();
    if email.is_empty() || !email.contains('@') {
        return Err("MEGA sign-in needs the account email.".into());
    }
    if password.is_empty() {
        return Err("Enter the MEGA password first.".into());
    }
    let endpoint = endpoint_of(endpoint)?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())?;
    let salt_info = api(&client, &endpoint, None, serde_json::json!([{"a":"us0","user": email}])).await?;
    let version = salt_info.get("v").and_then(|v| v.as_u64()).unwrap_or(1);
    let password_key = if version >= 2 {
        let salt = b64_decode(salt_info.get("s").and_then(|v| v.as_str()).unwrap_or(""))?;
        let mut derived = [0u8; 32];
        pbkdf2::<Hmac<Sha512>>(password.as_bytes(), &salt, 100_000, &mut derived)
            .map_err(|_| "MEGA password derivation failed.".to_string())?;
        let mut key = [0u8; 16];
        key.copy_from_slice(&derived[..16]);
        (key, b64_encode(&derived[16..]))
    } else {
        let key = prepare_key_v1(password);
        (key, stringhash(&email, &key))
    };
    let mut login_req = serde_json::json!({"a":"us","user": email, "uh": password_key.1});
    if !mfa.trim().is_empty() {
        login_req["mfa"] = serde_json::Value::String(mfa.trim().to_string());
    }
    let login = api(&client, &endpoint, None, serde_json::json!([login_req])).await?;
    let encrypted_master = b64_decode(login.get("k").and_then(|v| v.as_str()).unwrap_or(""))?;
    let master = decrypt_key_bytes(&encrypted_master, &password_key.0)?;
    if master.len() < 16 {
        return Err("MEGA sign-in did not return a master key.".into());
    }
    let mut master_key = [0u8; 16];
    master_key.copy_from_slice(&master[..16]);
    let sid = if let Some(tsid) = login.get("tsid").and_then(|v| v.as_str()) {
        let raw = b64_decode(tsid)?;
        if raw.len() < 32 {
            return Err("MEGA returned a temporary session that could not be read.".into());
        }
        let check = encrypt_key_bytes(&raw[..16], &master_key);
        if check != raw[raw.len() - 16..] {
            return Err("MEGA rejected the email or password.".into());
        }
        tsid.to_string()
    } else {
        let csid = login.get("csid").and_then(|v| v.as_str()).ok_or_else(|| "MEGA sign-in did not return a session.".to_string())?;
        let privk = b64_decode(login.get("privk").and_then(|v| v.as_str()).unwrap_or(""))?;
        let private_key = decrypt_key_bytes(&privk, &master_key)?;
        session_from_csid(csid, &private_key)?
    };
    Ok((
        client,
        endpoint,
        Session {
            sid,
            master_key,
            email,
        },
    ))
}

fn node_key(node: &serde_json::Value, master_key: &[u8; 16]) -> Option<Vec<u8>> {
    let key_field = node.get("k")?.as_str()?;
    let owner = node.get("u").and_then(|v| v.as_str()).unwrap_or("");
    for part in key_field.split('/') {
        let Some((handle, encoded)) = part.split_once(':') else { continue };
        if handle == owner || key_field.matches(':').count() == 1 {
            let encrypted = b64_decode(encoded).ok()?;
            return decrypt_key_bytes(&encrypted, master_key).ok();
        }
    }
    None
}

fn attribute_key(node_type: u64, key: &[u8]) -> Option<[u8; 16]> {
    if node_type == 0 {
        if key.len() < 32 {
            return None;
        }
        let mut out = [0u8; 16];
        for i in 0..16 {
            out[i] = key[i] ^ key[i + 16];
        }
        Some(out)
    } else if key.len() >= 16 {
        let mut out = [0u8; 16];
        out.copy_from_slice(&key[..16]);
        Some(out)
    } else {
        None
    }
}

fn decrypt_name(node: &serde_json::Value, master_key: &[u8; 16]) -> Option<String> {
    let node_type = node.get("t")?.as_u64()?;
    if node_type == 2 {
        return Some("Cloud Drive".into());
    }
    if node_type == 3 {
        return Some("Inbox".into());
    }
    if node_type == 4 {
        return Some("Rubbish Bin".into());
    }
    let key = node_key(node, master_key)?;
    let attr_key = attribute_key(node_type, &key)?;
    let encrypted = b64_decode(node.get("a")?.as_str()?).ok()?;
    if encrypted.len() % 16 != 0 || encrypted.is_empty() {
        return None;
    }
    let plain = cbc_crypt(&encrypted, &attr_key, false);
    let text = String::from_utf8_lossy(&plain);
    let trimmed = text.trim_end_matches('\0');
    let json = trimmed.strip_prefix("MEGA")?;
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    value.get("n")?.as_str().map(str::to_string)
}

async fn account_info(client: &reqwest::Client, endpoint: &str, session: &Session) -> Result<MegaAccountInfo, String> {
    let user = api(client, endpoint, Some(&session.sid), serde_json::json!([{"a":"ug"}])).await?;
    let quota = api(
        client,
        endpoint,
        Some(&session.sid),
        serde_json::json!([{"a":"uq","xfer":1,"strg":1}]),
    )
    .await?;
    Ok(MegaAccountInfo {
        email: user
            .get("email")
            .and_then(|v| v.as_str())
            .unwrap_or(&session.email)
            .to_string(),
        display_name: user.get("name").and_then(|v| v.as_str()).map(str::to_string),
        used_bytes: quota.get("cstrg").and_then(|v| v.as_u64()).unwrap_or(0),
        total_bytes: quota.get("mstrg").and_then(|v| v.as_u64()).unwrap_or(0),
    })
}

async fn list_files(
    client: &reqwest::Client,
    endpoint: &str,
    session: &Session,
) -> Result<MegaSyncResult, String> {
    let account = account_info(client, endpoint, session).await?;
    let listing = api(
        &client,
        &endpoint,
        Some(&session.sid),
        serde_json::json!([{"a":"f","c":1,"r":1}]),
    )
    .await?;
    let nodes = listing.get("f").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut names = std::collections::HashMap::new();
    let mut parents = std::collections::HashMap::new();
    let mut types = std::collections::HashMap::new();
    for node in &nodes {
        let Some(handle) = node.get("h").and_then(|v| v.as_str()) else { continue };
        types.insert(handle.to_string(), node.get("t").and_then(|v| v.as_u64()).unwrap_or(0));
        if let Some(parent) = node.get("p").and_then(|v| v.as_str()) {
            parents.insert(handle.to_string(), parent.to_string());
        }
        if let Some(name) = decrypt_name(node, &session.master_key) {
            names.insert(handle.to_string(), name);
        }
    }
    let mut files = Vec::new();
    for node in &nodes {
        let node_type = node.get("t").and_then(|v| v.as_u64()).unwrap_or(9);
        if node_type != 0 && node_type != 1 {
            continue;
        }
        let Some(handle) = node.get("h").and_then(|v| v.as_str()) else { continue };
        let mut current = handle.to_string();
        let mut in_trash = false;
        let mut path_parts = Vec::new();
        for _ in 0..32 {
            if types.get(&current) == Some(&4) {
                in_trash = true;
                break;
            }
            if let Some(name) = names.get(&current) {
                path_parts.push(name.clone());
            }
            let Some(parent) = parents.get(&current) else { break };
            current = parent.clone();
        }
        if in_trash {
            continue;
        }
        let Some(name) = names.get(handle) else { continue };
        path_parts.reverse();
        let folder = node_type == 1;
        let ts = node.get("ts").and_then(|v| v.as_u64()).unwrap_or(0);
        files.push(MegaRemoteEntry {
            id: handle.to_string(),
            remote_id: handle.to_string(),
            name: name.clone(),
            path: format!("/{}", path_parts.join("/")),
            is_folder: folder,
            size_bytes: node.get("s").and_then(|v| v.as_u64()).unwrap_or(0),
            mime_type: if folder { "inode/directory".into() } else { "application/octet-stream".into() },
            updated_at: if ts == 0 { String::new() } else { ts.to_string() },
        });
        if files.len() >= MAX_ENTRIES {
            break;
        }
    }
    Ok(MegaSyncResult { account, entries: files })
}

fn store_session(session: &Session, endpoint: &str) -> Result<(), String> {
    credentials_store::store_credentials(&ProviderCredentials {
        account_id: MEGA_ACCOUNT_ID.into(),
        provider: "MEGA Drive".into(),
        auth_kind: Some("password".into()),
        access_token: Some(session.sid.clone()),
        refresh_token: Some(b64_encode(&session.master_key)),
        expires_at: None,
        client_id: None,
        needs_reconnect: false,
        has_secret: false,
        username: Some(session.email.clone()),
        password: None,
        endpoint: Some(endpoint.trim_end_matches("/cs").trim_end_matches('/').to_string()),
        updated_at: chrono::Utc::now().to_rfc3339(),
    })
}

fn mark_reconnect() {
    if let Ok(Some(mut creds)) = credentials_store::load_credentials(MEGA_ACCOUNT_ID) {
        creds.needs_reconnect = true;
        let _ = credentials_store::store_credentials(&creds);
    }
}

fn session_from_store() -> Result<(String, Session), String> {
    let creds = credentials_store::load_credentials(MEGA_ACCOUNT_ID)?
        .ok_or_else(|| "Sign in to MEGA again.".to_string())?;
    if creds.needs_reconnect {
        return Err("Sign in to MEGA again.".into());
    }
    let sid = creds.access_token.filter(|value| !value.is_empty())
        .ok_or_else(|| "Sign in to MEGA again.".to_string())?;
    let master = b64_decode(creds.refresh_token.as_deref().unwrap_or(""))?;
    if master.len() < 16 {
        return Err("Sign in to MEGA again.".into());
    }
    let mut master_key = [0u8; 16];
    master_key.copy_from_slice(&master[..16]);
    let email = creds.username.unwrap_or_default();
    let endpoint = endpoint_of(creds.endpoint.as_deref().unwrap_or(""))?;
    Ok((endpoint, Session { sid, master_key, email }))
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())
}

/// Sign in with the MEGA email and password, list the account, and keep the session in the keychain.
/// The password itself is not stored.
#[tauri::command]
pub async fn mega_sign_in(
    email: String,
    password: String,
    mfa: Option<String>,
    endpoint: Option<String>,
) -> Result<MegaSyncResult, String> {
    let endpoint = endpoint.unwrap_or_default();
    let (client, api, session) = login(&email, &password, mfa.as_deref().unwrap_or(""), &endpoint).await?;
    let result = list_files(&client, &api, &session).await?;
    crate::blocking::run(move || store_session(&session, &api)).await?;
    Ok(result)
}

/// Check the email and password without saving a session.
#[tauri::command]
pub async fn mega_test(
    email: String,
    password: String,
    mfa: Option<String>,
    endpoint: Option<String>,
) -> Result<MegaAccountInfo, String> {
    let (client, api, session) = login(&email, &password, mfa.as_deref().unwrap_or(""), endpoint.as_deref().unwrap_or("")).await?;
    account_info(&client, &api, &session).await
}

/// List files with the session saved at sign-in.
#[tauri::command]
pub async fn mega_resume() -> Result<MegaSyncResult, String> {
    let (endpoint, session) = crate::blocking::run(session_from_store).await?;
    let client = http_client()?;
    match list_files(&client, &endpoint, &session).await {
        Ok(result) => Ok(result),
        Err(err) => {
            if err.contains("session") {
                let _ = crate::blocking::run(|| {
                    mark_reconnect();
                    Ok(())
                }).await;
            }
            Err(err)
        }
    }
}

/// Account details for the saved MEGA session, without listing files.
#[tauri::command]
pub async fn mega_resume_test() -> Result<MegaAccountInfo, String> {
    let (endpoint, session) = crate::blocking::run(session_from_store).await?;
    let client = http_client()?;
    match account_info(&client, &endpoint, &session).await {
        Ok(info) => Ok(info),
        Err(err) => {
            if err.contains("session") {
                let _ = crate::blocking::run(|| {
                    mark_reconnect();
                    Ok(())
                }).await;
            }
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attribute_round_trip() {
        let key = [7u8; 16];
        let mut plain = b"MEGA{\"n\":\"Notes.txt\"}".to_vec();
        while plain.len() % 16 != 0 {
            plain.push(0);
        }
        let encrypted = cbc_crypt(&plain, &key, true);
        let decrypted = cbc_crypt(&encrypted, &key, false);
        let text = String::from_utf8_lossy(&decrypted);
        assert!(text.starts_with("MEGA{\"n\":\"Notes.txt\"}"));
    }

    #[test]
    fn v1_password_key_is_stable() {
        let first = prepare_key_v1("correct horse");
        let second = prepare_key_v1("correct horse");
        assert_eq!(first, second);
        assert_ne!(first, prepare_key_v1("other password"));
    }

    #[test]
    fn hashcash_header_rejects_short_tokens() {
        let err = solve_hashcash("1:192:1:short").unwrap_err();
        assert!(err.contains("hashcash"));
    }
}
