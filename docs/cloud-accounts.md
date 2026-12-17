# Cloud accounts

Google Drive, Dropbox and OneDrive sign in with OAuth 2.0 (authorization code + PKCE). Nextcloud uses
WebDAV with an app password. Tokens and passwords are stored in the OS keychain and attached to
requests in Rust. The webview only learns that an account has a saved secret.

## How sign-in works

1. **Connect Cloud Storage Provider** → **Sign in with Google / Dropbox / Microsoft**.
2. Rust opens your browser, listens on a loopback address (`127.0.0.1` or `localhost`, a random free port)
   for the redirect, checks the `state` value, and exchanges the code with the PKCE verifier.
3. The access token, refresh token and expiry go to the keychain (`credentials_store.rs`).
4. `cloud_http` attaches the token for requests that name an `accountId`. It refreshes the token about two
   minutes before it expires and once more after a 401, serialised so parallel requests refresh once.
5. If the provider says the grant is invalid (revoked, expired, password change), the account is flagged
   `needsReconnect`. The sidebar shows "reconnect" and the account settings offer **Sign in again**.
   Network errors and provider outages never flag an account; the saved sign-in is kept.

A pasted access token still works as a fallback. It cannot be renewed, so a 401 shows "reconnect".

## Register the OAuth apps

CloudBreak ships no client IDs. Register your own app with each provider and give the app its client ID.
Client IDs are read from, in this order:

1. Environment variables when the app starts: `CLOUDBREAK_GOOGLE_CLIENT_ID`, `CLOUDBREAK_DROPBOX_CLIENT_ID`,
   `CLOUDBREAK_ONEDRIVE_CLIENT_ID`. Optional: `..._CLIENT_SECRET` and `..._REDIRECT_PORT`.
2. `cloud_oauth.json` in the app data folder:
   ```json
   {
     "google":   { "clientId": "…", "clientSecret": "…" },
     "dropbox":  { "clientId": "…" },
     "onedrive": { "clientId": "…" }
   }
   ```
   (`redirectPort` is also accepted per provider.)
3. Build time: the same environment variable names set while running `cargo build` / `tauri build`
   (`CLOUDBREAK_GOOGLE_CLIENT_ID`, `CLOUDBREAK_GOOGLE_CLIENT_SECRET`, `CLOUDBREAK_DROPBOX_CLIENT_ID`,
   `CLOUDBREAK_ONEDRIVE_CLIENT_ID`). Use this for a release build that you distribute.

Never commit a client secret. A desktop client ID is public by design; Google still requires the "secret"
that it issues for Desktop clients in the token request, and it is not a real secret either, but keep it out of git.

### Google Drive

1. Google Cloud Console → create a project → enable the **Google Drive API**.
2. Configure the OAuth consent screen. The scope `https://www.googleapis.com/auth/drive` is a restricted
   scope: while the app is in "Testing" only listed test users can sign in and refresh tokens expire after 7 days.
   Publishing for everyone needs Google's verification.
3. Credentials → **Create OAuth client ID** → application type **Desktop app**. Google accepts any loopback port.
4. Set `CLOUDBREAK_GOOGLE_CLIENT_ID` and `CLOUDBREAK_GOOGLE_CLIENT_SECRET`.

### Dropbox

1. Dropbox App Console → **Create app** → Scoped access → Full Dropbox.
2. Permissions: `account_info.read`, `files.metadata.read`, `files.metadata.write`, `files.content.read`, `files.content.write`.
3. Settings → add the redirect URI `http://127.0.0.1:53682/callback`. Dropbox compares redirect URIs exactly,
   so CloudBreak uses the fixed port 53682. To use another port, set `CLOUDBREAK_DROPBOX_REDIRECT_PORT` and register that URI.
4. Set `CLOUDBREAK_DROPBOX_CLIENT_ID` (the app key). No secret is needed with PKCE.

### OneDrive (Microsoft Graph)

1. Microsoft Entra admin center → App registrations → **New registration**. Supported account types:
   "Accounts in any organizational directory and personal Microsoft accounts".
2. Authentication → **Add a platform** → **Mobile and desktop applications** → add `http://localhost`.
   Microsoft ignores the port for loopback redirects, so the random port works.
3. API permissions → Microsoft Graph, delegated: `Files.ReadWrite`, `User.Read`, `offline_access`.
4. Set `CLOUDBREAK_ONEDRIVE_CLIENT_ID` (the application/client ID). No secret is needed.

## Files: upload, download, folders, rename, delete

Available for Google Drive, Dropbox, OneDrive and Nextcloud once the account is connected. Progress for uploads and
downloads shows in the transfer tray (bottom right), with Cancel.

| Action | Google Drive | Dropbox | OneDrive | Nextcloud (WebDAV) |
| --- | --- | --- | --- | --- |
| Upload | resumable session, 3.75 MiB chunks | single request up to 3.75 MiB, otherwise upload session | upload session, 3.75 MiB chunks | PUT up to 8 MiB, otherwise chunked upload (`/dav/uploads`) |
| Download | `alt=media`; Docs, Sheets, Slides export as docx, xlsx, pptx | `files/download` | `/items/{id}/content` (redirect followed) | GET |
| New folder | `files` create | `create_folder_v2` | `children` create | `MKCOL` |
| Rename | `PATCH name` | `move_v2` | `PATCH name` | `MOVE` |
| Delete | `trashed: true` (Drive trash) | `delete_v2` (Deleted files) | `DELETE` (recycle bin) | `DELETE` (trash bin when the Deleted files app is on) |

How it works: the webview reads a file a few MiB at a time and hands each chunk to Rust (`cloud_http_chunk`, raw
bytes, no base64), so a large file is never held whole in memory. Downloads stream to the app's temp media folder
(`cloud_http_download`) and then go through the normal save dialog. A failed chunk retries up to three times.
Rename and delete of folders re-list the account afterwards, because paths change.

Not covered: moving files between folders, resuming an interrupted upload after the app quits, a lazy per-folder
listing (the first sync reads up to 1000 entries), and Google shared drives beyond what `files.list` returns.

### Vault encryption

When the vault is unlocked, an upload is encrypted first and stored as `name.cbenc` in a self-describing container
(`CBCLOUD1`, salt, nonce, AES-256-GCM ciphertext, see `src/utils/cloudVault.ts`). Downloading a `.cbenc` file
decrypts it again while the vault is unlocked. The vault encrypts at most 32 MB in the app. A larger file asks
before it is uploaded unencrypted. A file is never silently uploaded in plain text while the vault is unlocked.
Local files use the separate streaming format (`CBSTRM01`); uploading those is not wired up.

## MEGA

MEGA is **not supported**. The Connect dialog lists it as "Not supported yet" and cannot select it. The previous code
only sent a pre-login request and showed a placeholder "Cloud Drive" folder, which made MEGA look connected.
That is removed, and a MEGA login saved by an older version is deleted from the keychain at launch.

Why: MEGA has no OAuth. Signing in means deriving the account key from the password on the client (PBKDF2 for
newer accounts, a legacy scheme for old ones), handling 2FA, and then decrypting every file name and every file with
per-node keys. `megajs` (MIT, about 1 MB) does this, but it talks to MEGA's API and storage servers itself, outside
`cloud_http`, so the webview CSP blocks it and the host allowlist would not cover it. Routing it through Rust means
patching its transport and allowing wildcard storage hosts. None of it can be tested here without a real MEGA
account, and a half-working client that holds the user's MEGA password is worse than none.
To add it later: bring the crypto into Rust or patch `megajs` to use `cloud_http`, add the MEGA hosts to
`cloud_hosts.rs`, and add an adapter beside the others.

## Network allowlist

Every cloud request goes through the `cloud_http` command (the webview CSP blocks direct network access), and
the OAuth, upload and download commands (`cloud_oauth.rs`, `cloud_transfer.rs`) reuse its checks.
`PROVIDER_API_SUFFIXES` and `PROVIDER_REDIRECT_SUFFIXES` in `src-tauri/src/cloud_http.rs` are the only lists of
reachable hosts. Add a host there and nowhere else:

- Requests must use https and a host name (no IP literals, no embedded credentials). Hosts that resolve to loopback,
  private, link-local or other special addresses are refused at connect time.
- `PROVIDER_API_SUFFIXES` holds the first-hop hosts: the OAuth sign-in and token endpoints, the API hosts, and the
  OneDrive upload-session hosts (`sharepoint.com`, `onedrive.com`, `1drv.com`), because a chunk is a direct PUT to
  that pre-authenticated URL. `PROVIDER_REDIRECT_SUFFIXES` holds download CDNs that are only valid as a redirect.
- Redirects are checked hop by hop.
- Nextcloud servers are self-hosted. A host is allowed only after the user approves it in a native dialog
  (`cloud_approve_host`); the approval is stored in `cloud_hosts.json`.
- Request bodies (including upload chunks) and JSON replies are capped at 32 MB. Streamed downloads go to a file in
  the temp media folder and are not size-capped.
- For a request that names an `accountId`, Rust picks the `Authorization` header from the keychain and ignores any
  `Authorization` header the webview sent.
