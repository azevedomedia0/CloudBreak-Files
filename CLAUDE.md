# CloudBreak Files

Tauri 2 + React 19 + Vite + Tailwind 4 desktop app. It manages many cloud accounts, has a client-side encrypted vault, and shares files through private P2P libraries. The app starts empty: there is no sample data.

## Commands
- Web dev: `npm install && npm run dev` (port 3000)
- Type check: `npm run lint`
- All tests, headless: `npm test` (= `npm run test:js` then `npm run test:rust`). CI (`.github/workflows/ci.yml`, on pull requests and pushes to main) runs `lint`, `build`, `test:js` in a JS job and `cargo test` in a separate Ubuntu Rust job.
- JS tests only (no Rust needed): `npm run test:js` runs the items below in order
  - Unit tests (Vitest, `src/**/*.test.{ts,tsx}`; node environment, component tests opt into jsdom with a `// @vitest-environment jsdom` docblock; includes Testing Library + axe-core component tests for the dialog focus trap, file-tile keyboard navigation, menus, reduced motion and the toast live region): `npm run test:unit` (`npx vitest` to watch)
  - Crypto interop, Web Crypto side only, against `tests/fixtures/crypto-interop.json`: `npm run test:crypto:interop`
  - Browser vault persistence: `npm run test:vault`
  - Prompt-injection scan and HTML hardening: `npm run test:content-safety`
  - HTML allowlist sanitizer, XSS corpus (jsdom) and its no-DOM fail-closed check: `npm run test:html`
  - Editor text round-trip (what gets written to local files): `npm run test:editor`
  - Browser accessibility pass: `npm run test:a11y` starts its own Vite server (port 3011), then runs axe-core and keyboard-only steps in real Chrome (`A11Y_URL` to use a running server, `A11Y_CHROME` for a Chrome binary, `A11Y_SHOTS` for screenshots). Fails on any axe violation, color contrast included.
- Rust tests: `npm run test:rust` (= `cd src-tauri && cargo test`; plus one hand-run Trash test: `cargo test trash_moves -- --ignored`). Includes the CBSTRM02 tamper/cleanup tests and `tests/fixtures/stream-format.json`; regenerate that fixture with `cargo test crypto::tests::emit_stream_format_fixture_json -- --nocapture`. On Linux it needs the WebKitGTK dev packages from the `rust` job in `ci.yml` and a current stable Rust (old toolchains such as 1.83 cannot parse newer crates).
- Crypto interop, both sides (Rust unit tests, then Web Crypto; the Web Crypto side also decrypts the CBSTRM02 fixture and checks tamper rejection): `npm run test:crypto`
- Upload picker regression (manual; needs a dev server and Playwright, see the script header): `BASE_URL=http://localhost:3000 npx tsx scripts/upload-picker-test.mts`
- Desktop app: `npm run tauri dev`
- In-app self-test (runs inside the real desktop app, debug build only): `npm run test:app`. It checks vault unlock and `vault.json`, the security policy, the asset protocol, local file saves, the path limits, video trim and save, drag permission and toolbar spacing. It uses a throwaway app data folder. Needs port 3000 free and ffmpeg.
- Release build: `npm run build:mac` (universal Apple Silicon + Intel; see `docs/notarized-distribution.md`; sets `CARGO_TARGET_DIR` outside OneDrive, `MACOSX_DEPLOYMENT_TARGET=11.0`)
- Linux Flatpak: `npm run build:flatpak` (Linux) or `npm run build:flatpak:docker` (Docker Desktop; see `docs/flatpak.md`). CI job `linux-flatpak` in `.github/workflows/release.yml`.
- Updater keys: `npm run updater:keys` (private key in `~/.tauri/`; see `docs/auto-updates.md`)

## Notes
- Do not run `npm install` inside a OneDrive folder if you can avoid it. `node_modules` will sync. Use `CARGO_TARGET_DIR` outside OneDrive for Rust builds.
- Never write Apple credentials, key IDs, key file paths, tokens or passwords into this file, the docs or commits. Release credentials live in the maintainer's shell or in GitHub Actions secrets.

- If a macOS build fails with `Failed to create app Assets.car: failed to run actool`, first confirm `CloudBreak-icon.icon` is not in `bundle.icon` (Tauri’s actool flags break glass Icon Studio docs). Otherwise run `pkill -x ibtoold` and rebuild from a normal terminal.

- Tauri runs a plain `fn` command on the UI thread. Any command that does slow work (PBKDF2, file crypto, ffmpeg, disk scans, TCP probes, keychain, Trash) must be `async` and put that work in `blocking::run` (`src-tauri/src/blocking.rs`). Never hold the vault mutex or any `std::sync::Mutex` guard across that call: copy the session key out first (`session_key` in `commands.rs`).

## What works
- **Vault crypto** (`src-tauri/src/crypto.rs`, `commands.rs`): AES-256-GCM, PBKDF2 (600,000 iterations), constant-time passphrase verifier. The session key is held in Rust, not JS. Small blobs still use the 32 MB IPC path; desktop local files use path-based streaming encrypt (`encrypt_session_file` / `CBSTRM02`, no size cap). CBSTRM02 (`crypto.rs` `encrypt_file_stream`) derives a per-file key by HKDF from the session key and the header, and binds the header, chunk index and a final-chunk flag into each chunk's nonce and AAD, so truncation, extension, reordering, duplication, swapped chunks and header edits fail authentication. Encrypt and decrypt write to a hidden `.<name>.<id>.cbtmp` file next to the target, fsync and rename on success, and delete it on any error, so a failed decrypt leaves no plaintext and keeps an existing target. Existing `CBSTRM01` files still decrypt (read-only, per-chunk authentication only).
- **Vault passphrase check** is saved: `vault.json` in the app data folder in the desktop app (`vault_store.rs`), localStorage in the browser (`services/browserVaultStore.ts`). A corrupt file or entry is an error and is never silently replaced.
- **Encrypt buttons and uploads** encrypt with the vault session key when the vault is unlocked (`utils/fileEncryption.ts`, `hooks/useFileActions.ts`).
- **Rust and Web Crypto** use the same format. `npm run test:crypto` checks both directions against a fixture.
- **P2P libraries** (`src-tauri/src/p2p/`): chunked AES-GCM file encryption, encrypted manifests, X25519 key wrapping, invite links. Create accepts a `localPath` (streamed ingest) or base64 under 32 MB; large files materialize via `p2p_materialize_file` (temp path + asset URL). Invitees stay `pending` until a real swarm peer connects.
- **Media** (`src-tauri/src/media.rs`): photo adjustments (image crate) and video trim/convert. Video uses a bundled `ffmpeg` sidecar in release builds (`npm run fetch:ffmpeg` / `build:mac`); otherwise Homebrew or PATH. Missing ffmpeg shows a first-run toast and a banner in the video trim/convert UI.
- **Local files** (desktop app, `src-tauri/src/local_fs.rs`, `services/localFsBridge.ts`): the native folder picker adds a folder. Cloudbreak scans it, remembers it across launches (`local_roots.json` in the app data folder) and loads media through Tauri's asset protocol. The Local Files sidebar refresh button rescans all remembered folders from disk. Every read, write and rename is checked against the added folders: `..`, symlinks and paths outside them are refused (11 unit tests). Saving a text or HTML document writes it in place. An edited photo is saved as a new file next to the original. Renaming renames on disk. "Delete" moves a local file to the Trash (restorable; macOS Cocoa API, no Finder permission prompt). A video converted from a local file is read in place and saved with the native save dialog or a chosen folder (`local_save_from_temp`). Word, PDF and other formats the editor cannot produce are never overwritten. `src-tauri/Info.plist` holds the macOS permission texts.
- **Sidebar network & devices** (`src-tauri/src/mounted_volumes.rs`, `hooks/useSidebarSources.ts`): macOS lists mounted `/Volumes` and network shares via `getmntinfo`; saved SMB/NFS servers are probed over TCP and only marked online when they respond. Connect to Server opens the share in Finder and saves the entry; no demo NAS placeholders. Removable drives can be ejected via `diskutil`.
- **Media commands** (`media_read_temp`, `media_cleanup_temp`, `trim_video_stream`) only accept paths inside the app's temp media folder.
- **Webview trust boundary** (assume script could run in the web view; see `src-tauri/src/cloud_http.rs`, `terminal.rs`, `src/utils/htmlSanitizer.ts`):
  - `cloud_http` is not a general proxy. https only, no IP literals, no URL credentials. The host must be a provider API host (Google, Dropbox, Microsoft, MEGA) or a Nextcloud server the user approved in a native dialog (`cloud_approve_host`, stored in `cloud_hosts.json`; saved Nextcloud accounts are seeded once on upgrade). Hosts that resolve to loopback, private, link-local, CGNAT or other special-use addresses are refused at connect time (so DNS rebinding is covered), every redirect hop is re-checked (a Nextcloud host may only redirect to itself), request and response bodies are capped at 32 MB, and a request has a 45 s deadline. Custom endpoints for Google, Dropbox, OneDrive and MEGA are no longer honoured. Nextcloud servers on a private address (LAN, `.local`) are refused. Corporate HTTP proxies from the environment are still used, and then the proxy does the DNS lookup.
  - The terminal is off until the user opts in (Preferences, Security, or the panel's button). Turning it on shows a native confirmation (`terminal_set_enabled`; the web view cannot answer it) and is saved in `terminal_optin.json`; turning it off closes every shell. `terminal_create`/`terminal_write` refuse while it is off. New shells start in an added folder (a requested cwd must be inside one; with no added folder it refuses), at most 8 tabs. This is a starting directory, not a sandbox: the shell can `cd` anywhere the user can. Risk: it runs as the user, so script in the web view could drive it once opted in.
  - HTML from files, the clipboard and the editor goes through DOMPurify with a closed tag/attribute allowlist (`htmlSanitizer.ts`): no script, SVG, MathML, forms, `<style>`, `class`/`id`, event handlers or non-http(s)/mailto/tel URLs; `data:` only for raster images on `<img>`; inline `style` is filtered per property. It runs on open, paste, insert, save, print and download. With no DOM it fails closed (escaped text). Iframes keep `sandbox`.
  - The capability file grants only what the web view calls: core defaults, window drag/maximize, updater check/install, process restart. No JS dialog plugin (native dialogs are opened from Rust). The release CSP no longer allows Unsplash images or form posts. The dev CSP still has `'unsafe-inline'` scripts for Vite, and styles keep `'unsafe-inline'` (React inline styles) and Google Fonts (the editor font picker).
- **Cloud accounts** (`services/cloud/`): Google Drive, Dropbox, OneDrive, MEGA login, Nextcloud. Saved connections are re-synced at launch (`hooks/useCloudAccounts.ts`). One that cannot be reached shows as offline. Provider tokens/passwords live in the **OS keychain** on desktop (`src-tauri/src/credentials_store.rs` via the `keyring` crate); the browser preview still uses localStorage. Legacy localStorage entries are migrated into the keychain once and cleared.
- **Desktop shell**: signed, hardened-runtime, notarized macOS build. `macOSPrivateApi` is on so the transparent window works. The app icon is `src-tauri/icons/CloudBreak-icon.icon` (Icon Composer). The toolbar leaves room for the native window buttons.
- **Auto-updates** (`tauri-plugin-updater`): minisign pubkey in `tauri.conf.json`; manifest at GitHub Releases `latest.json`; Profile → Preferences “Check for updates”; CI signs with `TAURI_SIGNING_PRIVATE_KEY` (see `docs/auto-updates.md`).

## Accessibility
- Every modal uses `useDialogA11y` (`src/a11y/useDialogA11y.ts`): `role="dialog"`, `aria-modal`, labelled by its title, focus moves in, Tab is trapped, Escape closes, focus returns to the trigger. New modals must use it. Menus use `useMenuKeyboard` (`src/a11y/useMenuKeyboard.ts`) and the shared parts in `components/file-browser/MenuParts.tsx`.
- File tiles/rows (Icons, List, Columns, Gallery) are `listbox`/`grid` items with a roving tabindex (`src/a11y/itemNavigation.ts`, handler in `FileBrowser.tsx`). Arrows move, Shift+Arrow extends, Space toggles selection, Enter opens, F2 renames, Delete trashes, Cmd/Ctrl+Y is Quick Look, Menu key / Shift+F10 opens the context menu.
- Reduced motion: the OS setting and Settings → Reduce motion both apply (`src/a11y/useReducedMotion.ts`, CSS in `index.css`, `MotionPreferences` for `motion` and lucide-animated).

## Layout
- `src/App.tsx` (about 1,100 lines) wires state together. Logic lives in hooks: `useFileActions`, `useVault`, `useP2pLibraries`, `useCloudAccounts`, `useNotifications`, `useSidebarSources`, `useStartupChecks`, plus `useResizablePanel`, `useToast`, `useGlobalShortcuts`.
- **Code splitting and errors**: the document editor, photo editor, video player, terminal, settings, vault, cloud account and sidebar modals are `React.lazy` chunks (`utils/lazyNamed.ts`), wrapped in `components/boundaries/` (`ErrorBoundary`, `LazyPanel`, `LazyModal`). `main.tsx` adds an app-level boundary. Vendor chunks (react, motion, tauri, xterm) are set in `vite.config.ts`, which also tree-shakes `lucide-animated`. Do not add `catch {}` that swallows errors: use `utils/logger.ts` (`logWarn`, `logError`, `logAndFallback`, `reportUserError` for a toast from components without `showToast`) or a comment that says why ignoring is right.
- **Fonts** are bundled with `@fontsource/*` (`src/fonts.ts`, `components/document-editor/editorFonts.ts`). Nothing loads from Google at runtime, and the CSP allows no font hosts. The document editor's font picker lists system fonts plus the bundled families (`utils/documentFonts.ts`).
- Big components are split into folders: `components/file-browser/`, `components/sidebar/`, `components/video-player/`, `components/document-editor/`.

## App icon
`src-tauri/icons/CloudBreak-icon.icon` is the Icon Composer source. Shipped builds use `icon.icns` (not `Assets.car`) because Tauri 2.12’s actool invocation fails on glass Icon Studio documents. Regenerate the classic icons from a render when the design changes:
1. `ictool src-tauri/icons/CloudBreak-icon.icon --export-image --output-file design/app-icon-1024.png --platform macOS --rendition Default --width 1024 --height 1024 --scale 1` (`ictool` is in Xcode's Icon Composer.app)
2. `npx tauri icon design/app-icon-1024.png -o /tmp/icons`
3. Copy those six files into `src-tauri/icons/`. `public/icon.png` is the web favicon.

## Not verified
- Things that need a person at the screen: the native folder picker and save dialog, the macOS permission prompts (Desktop, Documents, Downloads, external drives), and actually dragging the window by the toolbar. The self-test confirms the drag permission is granted, that 55% of the toolbar is draggable space, and that the toolbar clears the native window buttons by 8px, but it cannot send mouse events.
- A real first launch on a second Mac or fresh user account (Gatekeeper prompt). A simulated quarantined download on the dev Mac passed.
- `.github/workflows/release.yml` has never been run.

## Remaining work
- The Windows build is only configured in the workflow. It is untested and unsigned.
- Linux Flatpak packaging is in-repo (`flatpak/`, `npm run build:flatpak`); CI builds it on Ubuntu. Flathub from-source submission is not done yet.
