/**
 * Browser-mode vault persistence (localStorage).
 * Mirrors src-tauri/src/vault_store.rs: either a legacy salted-hash verifier or a keyring
 * (the vault key wrapped by the passphrase). Never the passphrase or a plain key.
 * Formats match Rust vault.json so the fields stay interchangeable.
 */
import { KEYRING_VERSION, type StoredKeyring } from './vaultKeyring';

const STORAGE_KEY = 'cloudbreak.vault.verifier';
const BACKUP_KEY = 'cloudbreak.vault.verifier.bak';
const CORRUPT_MESSAGE =
  'Vault data in browser storage is corrupted. If you saved a recovery key, use Recover vault on the unlock screen.';

export type StoredVault = StoredPassphraseVerifier | StoredKeyring;

export function isKeyring(vault: StoredVault): vault is StoredKeyring {
  return 'version' in vault;
}

/** Same shape as Rust `PassphraseVerifier` JSON (camelCase not used — Rust uses snake-free field names). */
export interface StoredPassphraseVerifier {
  iterations: number;
  salt: string; // hex, 16 bytes
  hash: string; // hex, 32 bytes
}

const HEX16 = /^[0-9a-f]{32}$/i;
const HEX32 = /^[0-9a-f]{64}$/i;

function isValidVerifier(value: unknown): value is StoredPassphraseVerifier {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.iterations === 'number'
    && Number.isInteger(v.iterations)
    && v.iterations > 0
    && typeof v.salt === 'string'
    && HEX16.test(v.salt)
    && typeof v.hash === 'string'
    && HEX32.test(v.hash)
  );
}

const HEX12 = /^[0-9a-f]{24}$/i;
const HEX48 = /^[0-9a-f]{96}$/i;
const FINGERPRINT = /^([0-9a-f]{2}:){7}[0-9a-f]{2}$/i;

function isValidKeyring(value: unknown): value is StoredKeyring {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const kdf = v.kdf as Record<string, unknown> | undefined;
  const wrapped = v.wrappedKey as Record<string, unknown> | undefined;
  return (
    typeof v.version === 'number'
    && !!kdf
    && typeof kdf.algorithm === 'string'
    && typeof kdf.iterations === 'number'
    && Number.isInteger(kdf.iterations)
    && kdf.iterations > 0
    && typeof kdf.salt === 'string'
    && HEX16.test(kdf.salt)
    && !!wrapped
    && typeof wrapped.nonce === 'string'
    && HEX12.test(wrapped.nonce)
    && typeof wrapped.ciphertext === 'string'
    && HEX48.test(wrapped.ciphertext)
    && typeof v.keyFingerprint === 'string'
    && FINGERPRINT.test(v.keyFingerprint)
  );
}

/**
 * Load the persisted vault. Returns null when none exists yet.
 * A corrupt entry is an error (never silently replaced), matching Rust vault_store.
 */
export function loadBrowserVault(): StoredVault | null {
  if (typeof localStorage === 'undefined') return null;
  let raw: string | null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    throw new Error('Could not read the vault from browser storage');
  }
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(CORRUPT_MESSAGE);
  }
  if (parsed && typeof parsed === 'object' && 'version' in parsed) {
    if (isValidKeyring(parsed) && parsed.version > KEYRING_VERSION) {
      throw new Error('This vault was made by a newer version of the app. Update the app to open it.');
    }
    if (!isValidKeyring(parsed) || parsed.version !== KEYRING_VERSION) throw new Error(CORRUPT_MESSAGE);
    return parsed;
  }
  if (!isValidVerifier(parsed)) throw new Error(CORRUPT_MESSAGE);
  return parsed;
}

/** Persist the vault. The entry it replaces is kept under a backup key. */
export function saveBrowserVault(vault: StoredVault): void {
  if (!(isKeyring(vault) ? isValidKeyring(vault) : isValidVerifier(vault))) {
    throw new Error('Refusing to save an invalid vault');
  }
  if (typeof localStorage === 'undefined') {
    throw new Error('Browser storage is not available');
  }
  try {
    const previous = localStorage.getItem(STORAGE_KEY);
    if (previous !== null) localStorage.setItem(BACKUP_KEY, previous);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(vault));
  } catch (err) {
    throw new Error(
      `Could not save the vault: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Raw text of the stored entry, so recovery can keep a copy of an unreadable one. */
export function readRawBrowserVault(): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Keep a copy of an entry that recovery is about to replace. */
export function keepReplacedBrowserVault(raw: string): void {
  try {
    localStorage.setItem(`${STORAGE_KEY}.replaced-${Date.now()}`, raw);
  } catch {
    throw new Error('Could not keep a copy of the old vault data');
  }
}

/** Remove the persisted vault (tests / explicit reset only). */
export function clearBrowserVault(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(BACKUP_KEY);
  } catch {
    /* only used by tests and explicit resets; a storage error here leaves the verifier in place */
  }
}

export function browserVaultStorageKey(): string {
  return STORAGE_KEY;
}
