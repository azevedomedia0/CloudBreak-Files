/**
 * Rust Native Backend & Tauri IPC Bridge
 * Calls the native Rust commands inside Tauri. In a plain browser, it uses
 * Web Crypto with the same data format, so both paths read each other's output.
 *
 * Format: PBKDF2-HMAC-SHA256 (600,000 iterations, 16-byte salt) -> AES-256-GCM
 * (12-byte nonce). Ciphertext, nonce and salt are hex strings.
 *
 * File encryption uses a session key derived on vault unlock and held in Rust
 * (or a non-extractable CryptoKey in browser mode). The passphrase is not kept in JS.
 */

import { invoke, isTauri } from '@tauri-apps/api/core';
import { withJob, type JobOptions } from './jobBridge';
import {
  isKeyring,
  keepReplacedBrowserVault,
  loadBrowserVault,
  readRawBrowserVault,
  saveBrowserVault,
  type StoredVault,
} from './browserVaultStore';
import {
  KeyringUnwrapError,
  asBuffer,
  createKeyring,
  decodeRecoveryKey,
  deriveKeyBytes,
  domainSalt,
  encodeRecoveryKey,
  fingerprintFromKeyBytes,
  fromHex,
  sha256Hex,
  toHex,
  unwrapVaultKey,
  wrapVaultKey,
} from './vaultKeyring';

export interface RustEncryptedAsset {
  ciphertext: string;
  nonce: string;
  salt: string;
  keyFingerprint: string;
  sha256Checksum: string;
}

/** Path-based streaming vault encrypt (desktop). No 32 MB / base64 IPC limit. */
export interface RustStreamEncryptResult {
  outputPath: string;
  salt: string;
  keyFingerprint: string;
  sha256Checksum: string;
  sizeBytes: number;
  chunkCount: number;
  algorithm: string;
}

/** Result of an unlock. `recoveryKey` is only set when the unlock created a new vault. */
export interface VaultUnlockOutcome {
  created: boolean;
  recoveryKey?: string;
}

export interface RustStorageStats {
  totalUsed: number;
  totalQuota: number;
  activeNodes: number;
}

type InvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

// Keep in sync with PBKDF2_ITERATIONS / MAX_SESSION_BYTES in src-tauri/src/crypto.rs.
const MIN_PASSPHRASE_LEN = 8;
const MAX_SESSION_BYTES = 32 * 1024 * 1024;
const VERIFIER_DOMAIN = 'aethercloud-vault-verifier';
const SESSION_KEY_DOMAIN = 'aethercloud-file-session';

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function assertPassphrase(passphrase: string | undefined): asserts passphrase is string {
  if (!passphrase || [...passphrase].length < MIN_PASSPHRASE_LEN) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LEN} characters`);
  }
}

function assertSessionSize(byteLength: number): void {
  if (byteLength > MAX_SESSION_BYTES) {
    throw new Error(
      `File is too large to encrypt in-session (max ${MAX_SESSION_BYTES / (1024 * 1024)} MB)`
    );
  }
}

async function aesKey(raw: Uint8Array, usage: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', asBuffer(raw), { name: 'AES-GCM' }, false, usage);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

class RustBridgeService {
  /**
   * Browser-mode vault record (legacy verifier or keyring). Loaded from localStorage on demand
   * so the passphrase check survives reload. Session key is still memory-only.
   */
  private webVault: StoredVault | null = null;
  private webVaultLoaded = false;
  private webUnlocked = false;
  /** Non-extractable AES-GCM key held only while the vault is unlocked (browser mode). */
  private webSessionKey: CryptoKey | null = null;
  private webSessionFingerprint: string | null = null;

  private getInvoke(): InvokeFn | null {
    return isTauri() ? (invoke as InvokeFn) : null;
  }

  private isTauriAvailable(): boolean {
    return this.getInvoke() !== null;
  }

  public getBackendEngineName(): 'Rust (Tauri Native)' | 'Rust WebCore Engine' {
    return this.isTauriAvailable() ? 'Rust (Tauri Native)' : 'Rust WebCore Engine';
  }

  public getMaxSessionBytes(): number {
    return MAX_SESSION_BYTES;
  }

  public async computeSha256(content: string): Promise<string> {
    const invoke = this.getInvoke();
    if (invoke) {
      return (await invoke('compute_sha256_checksum', { content })) as string;
    }
    return sha256Hex(new TextEncoder().encode(content));
  }

  /** Encrypt text with AES-256-GCM. A passphrase of 8 or more characters is required. */
  public async encryptData(plaintext: string, passphrase: string): Promise<RustEncryptedAsset> {
    assertPassphrase(passphrase);

    const invoke = this.getInvoke();
    if (invoke) {
      return (await invoke('encrypt_data', { req: { plaintext, passphrase } })) as RustEncryptedAsset;
    }

    const data = new TextEncoder().encode(plaintext);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const keyBytes = await deriveKeyBytes(passphrase, salt);
    const key = await aesKey(keyBytes, ['encrypt']);
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv: asBuffer(nonce) }, key, asBuffer(data))
    );
    const fingerprint = await fingerprintFromKeyBytes(keyBytes);
    keyBytes.fill(0);

    return {
      ciphertext: toHex(cipher),
      nonce: toHex(nonce),
      salt: toHex(salt),
      keyFingerprint: fingerprint,
      sha256Checksum: await sha256Hex(data),
    };
  }

  /** Decrypt data from `encryptData`. It throws if the passphrase is wrong or the data changed. */
  public async decryptData(
    asset: Pick<RustEncryptedAsset, 'ciphertext' | 'nonce' | 'salt'>,
    passphrase: string
  ): Promise<string> {
    assertPassphrase(passphrase);

    const invoke = this.getInvoke();
    if (invoke) {
      return (await invoke('decrypt_data', {
        req: { ciphertext: asset.ciphertext, nonce: asset.nonce, salt: asset.salt, passphrase },
      })) as string;
    }

    const nonce = fromHex(asset.nonce);
    if (nonce.length !== 12) throw new Error('Invalid nonce length');
    const keyBytes = await deriveKeyBytes(passphrase, fromHex(asset.salt));
    const key = await aesKey(keyBytes, ['decrypt']);
    keyBytes.fill(0);
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: asBuffer(nonce) },
        key,
        asBuffer(fromHex(asset.ciphertext))
      );
      return new TextDecoder('utf-8', { fatal: true }).decode(plain);
    } catch {
      throw new Error('Decryption failed - invalid key or corrupted payload');
    }
  }

  /**
   * Encrypt file bytes with the vault session key. Requires an unlocked vault.
   * The passphrase is never passed here — the key lives in Rust (or a non-extractable
   * CryptoKey in browser mode).
   */
  public async encryptWithSession(data: Uint8Array): Promise<RustEncryptedAsset> {
    assertSessionSize(data.byteLength);

    const invoke = this.getInvoke();
    if (invoke) {
      return (await invoke('encrypt_session_data', {
        req: { plaintextBase64: bytesToBase64(data) },
      })) as RustEncryptedAsset;
    }

    if (!this.webUnlocked || !this.webSessionKey) {
      throw new Error('Vault is locked — unlock to encrypt files');
    }

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: asBuffer(nonce) },
        this.webSessionKey,
        asBuffer(data)
      )
    );

    return {
      ciphertext: toHex(cipher),
      nonce: toHex(nonce),
      salt: toHex(salt),
      keyFingerprint: this.webSessionFingerprint ?? 'unknown',
      sha256Checksum: await sha256Hex(data),
    };
  }

  /**
   * Stream-encrypt a local file on disk (desktop). Use for files over 32 MB or to avoid base64 IPC.
   */
  public async encryptSessionFile(
    path: string,
    outputPath?: string,
    job?: JobOptions,
  ): Promise<RustStreamEncryptResult> {
    const invoke = this.getInvoke();
    if (!invoke) {
      throw new Error('Streaming file encryption requires the desktop app');
    }
    return withJob(
      jobId =>
        invoke('encrypt_session_file', {
          req: { path, outputPath: outputPath ?? null, jobId },
        }) as Promise<RustStreamEncryptResult>,
      job,
    );
  }

  /** Stream-decrypt a CBSTRM02 (or legacy CBSTRM01) vault file to an allowed local path (desktop). */
  public async decryptSessionFile(
    path: string,
    outputPath: string,
  ): Promise<RustStreamEncryptResult> {
    const invoke = this.getInvoke();
    if (!invoke) {
      throw new Error('Streaming file decryption requires the desktop app');
    }
    return (await invoke('decrypt_session_file', {
      req: { path, outputPath },
    })) as RustStreamEncryptResult;
  }

  /** Decrypt file bytes produced by `encryptWithSession`. Requires an unlocked vault. */
  public async decryptWithSession(
    asset: Pick<RustEncryptedAsset, 'ciphertext' | 'nonce' | 'salt'>
  ): Promise<Uint8Array> {
    const invoke = this.getInvoke();
    if (invoke) {
      const b64 = (await invoke('decrypt_session_data', {
        req: {
          ciphertext: asset.ciphertext,
          nonce: asset.nonce,
          salt: asset.salt,
        },
      })) as string;
      return base64ToBytes(b64);
    }

    if (!this.webUnlocked || !this.webSessionKey) {
      throw new Error('Vault is locked — unlock to decrypt files');
    }

    const nonce = fromHex(asset.nonce);
    if (nonce.length !== 12) throw new Error('Invalid nonce length');
    const ciphertext = fromHex(asset.ciphertext);
    assertSessionSize(ciphertext.byteLength);

    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: asBuffer(nonce) },
        this.webSessionKey,
        asBuffer(ciphertext)
      );
      return new Uint8Array(plain);
    } catch {
      throw new Error('Decryption failed - invalid key or corrupted payload');
    }
  }

  private async establishWebSession(keyBytes: Uint8Array): Promise<void> {
    this.webSessionFingerprint = await fingerprintFromKeyBytes(keyBytes);
    this.webSessionKey = await aesKey(keyBytes, ['encrypt', 'decrypt']);
    this.webUnlocked = true;
  }

  private clearWebSession(): void {
    this.webSessionKey = null;
    this.webSessionFingerprint = null;
    this.webUnlocked = false;
  }

  /** Load the vault record from localStorage once (browser mode only). */
  private ensureWebVaultLoaded(): void {
    if (this.webVaultLoaded) return;
    this.webVault = loadBrowserVault();
    this.webVaultLoaded = true;
  }

  /** Check the passphrase against a stored vault and return the file-encryption key bytes. */
  private async webKeyFromVault(vault: StoredVault, passphrase: string): Promise<Uint8Array> {
    if (isKeyring(vault)) {
      try {
        return await unwrapVaultKey(vault, passphrase);
      } catch (err) {
        if (err instanceof KeyringUnwrapError) throw new Error('Incorrect passphrase');
        throw err;
      }
    }
    const candidate = toHex(
      await deriveKeyBytes(passphrase, domainSalt(VERIFIER_DOMAIN, fromHex(vault.salt)), vault.iterations)
    );
    if (!constantTimeEqual(candidate, vault.hash.toLowerCase())) {
      throw new Error('Incorrect passphrase');
    }
    return deriveKeyBytes(passphrase, domainSalt(SESSION_KEY_DOMAIN, fromHex(vault.salt)), vault.iterations);
  }

  /** True when a vault passphrase has been set (browser: localStorage; Tauri: always unknown → false). */
  public hasVaultConfigured(): boolean {
    if (this.isTauriAvailable()) return false;
    try {
      this.ensureWebVaultLoaded();
      return this.webVault !== null;
    } catch {
      return true; // corrupt store still means a vault was configured
    }
  }

  /**
   * Unlock the vault. The first unlock after launch creates it and returns its recovery key,
   * once. Later unlocks must match the passphrase.
   */
  public async unlockVault(passphrase: string): Promise<VaultUnlockOutcome> {
    assertPassphrase(passphrase);

    const invokeFn = this.getInvoke();
    if (invokeFn) {
      return (await invokeFn('unlock_sovereign_vault', { passphrase })) as VaultUnlockOutcome;
    }

    this.ensureWebVaultLoaded();

    if (!this.webVault) {
      const { keyring, key } = await createKeyring(passphrase);
      // Persist before marking unlocked so a crash never unlocks without a stored vault.
      saveBrowserVault(keyring);
      this.webVault = keyring;
      const recoveryKey = await encodeRecoveryKey(key);
      await this.establishWebSession(key);
      key.fill(0);
      return { created: true, recoveryKey };
    }

    const key = await this.webKeyFromVault(this.webVault, passphrase);
    await this.establishWebSession(key);
    key.fill(0);
    return { created: false };
  }

  /**
   * Re-wrap the vault key under a new passphrase. Encrypted files stay readable because the
   * file key itself does not change.
   */
  public async changeVaultPassphrase(oldPassphrase: string, newPassphrase: string): Promise<void> {
    assertPassphrase(newPassphrase);
    const invokeFn = this.getInvoke();
    if (invokeFn) {
      await invokeFn('vault_change_passphrase', { oldPassphrase, newPassphrase });
      return;
    }
    this.ensureWebVaultLoaded();
    if (!this.webUnlocked) throw new Error('Unlock the vault to change its passphrase');
    if (!this.webVault) throw new Error('The vault data is missing. Use your recovery key to rebuild it.');
    const key = await this.webKeyFromVault(this.webVault, oldPassphrase);
    try {
      const keyring = await wrapVaultKey(newPassphrase, key);
      saveBrowserVault(keyring);
      this.webVault = keyring;
    } finally {
      key.fill(0);
    }
  }

  /** The recovery key for the unlocked vault. Needs the passphrase again. */
  public async getRecoveryKey(passphrase: string): Promise<string> {
    const invokeFn = this.getInvoke();
    if (invokeFn) {
      return (await invokeFn('vault_recovery_key', { passphrase })) as string;
    }
    this.ensureWebVaultLoaded();
    if (!this.webUnlocked) throw new Error('Unlock the vault to see its recovery key');
    if (!this.webVault) throw new Error('The vault data is missing. Use your recovery key to rebuild it.');
    const key = await this.webKeyFromVault(this.webVault, passphrase);
    try {
      return await encodeRecoveryKey(key);
    } finally {
      key.fill(0);
    }
  }

  /**
   * Rebuild vault access from the recovery key and set a new passphrase, then unlock.
   * Works when the vault data was lost or the passphrase was forgotten. A keyring for a
   * different key is never replaced; any other existing data is copied aside first.
   */
  public async recoverVault(recoveryKey: string, newPassphrase: string): Promise<void> {
    assertPassphrase(newPassphrase);
    const invokeFn = this.getInvoke();
    if (invokeFn) {
      await invokeFn('vault_recover', { recoveryKey, newPassphrase });
      return;
    }

    const key = await decodeRecoveryKey(recoveryKey);
    try {
      let existing: StoredVault | null = null;
      try {
        existing = loadBrowserVault();
      } catch {
        existing = null; // unreadable data: recovery replaces it, after keeping a copy
      }
      if (existing && isKeyring(existing) && existing.keyFingerprint !== (await fingerprintFromKeyBytes(key))) {
        throw new Error('This recovery key does not belong to this vault.');
      }
      const raw = readRawBrowserVault();
      if (raw !== null) keepReplacedBrowserVault(raw);

      const keyring = await wrapVaultKey(newPassphrase, key);
      saveBrowserVault(keyring);
      this.webVault = keyring;
      this.webVaultLoaded = true;
      await this.establishWebSession(key);
    } finally {
      key.fill(0);
    }
  }

  public async lockVault(): Promise<void> {
    const invokeFn = this.getInvoke();
    if (invokeFn) {
      await invokeFn('lock_sovereign_vault');
      return;
    }
    this.clearWebSession();
  }

  public async isVaultUnlocked(): Promise<boolean> {
    const invokeFn = this.getInvoke();
    if (invokeFn) return (await invokeFn('check_vault_status')) as boolean;
    return this.webUnlocked;
  }

  /** Test helper: drop in-memory browser vault state (simulates a page reload). */
  public resetBrowserVaultMemoryForTests(): void {
    this.webVault = null;
    this.webVaultLoaded = false;
    this.clearWebSession();
  }
}

export const rustBridge = new RustBridgeService();
