/**
 * Web Crypto side of the vault keyring. Mirrors src-tauri/src/keyring.rs byte for byte:
 * a random 256-bit vault key wrapped by a passphrase-derived key (AES-256-GCM, fixed AAD),
 * plus the `CBRK1-...` recovery-key text format. `npm run test:crypto` checks both against a fixture.
 */

export const PBKDF2_ITERATIONS = 600_000;
export const KEYRING_VERSION = 2;

const KEK_DOMAIN = 'cloudbreak-vault-kek';
const KEYRING_AAD = 'cloudbreak-vault-keyring-v2';
const KDF_NAME = 'PBKDF2-HMAC-SHA256';
const RECOVERY_PREFIX = 'CBRK1';
const RECOVERY_CHECK_DOMAIN = 'cloudbreak-recovery-check';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const KEY_LEN = 32;
const WRAPPED_LEN = KEY_LEN + 16;

/** Same shape as the `vault.json` keyring written by Rust. */
export interface StoredKeyring {
  version: number;
  kdf: { algorithm: string; iterations: number; salt: string };
  wrappedKey: { nonce: string; ciphertext: string };
  keyFingerprint: string;
}

export const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

export const fromHex = (hex: string): Uint8Array => {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
};

export const asBuffer = (bytes: Uint8Array): BufferSource => bytes as unknown as BufferSource;

export function domainSalt(domain: string, salt: Uint8Array): Uint8Array {
  const domainBytes = new TextEncoder().encode(domain);
  const out = new Uint8Array(domainBytes.length + salt.length);
  out.set(domainBytes, 0);
  out.set(salt, domainBytes.length);
  return out;
}

export async function deriveKeyBytes(
  passphrase: string,
  salt: Uint8Array,
  iterations: number = PBKDF2_ITERATIONS
): Promise<Uint8Array> {
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw new Error('Invalid PBKDF2 iteration count');
  }
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: asBuffer(salt), iterations, hash: 'SHA-256' },
    material,
    256
  );
  return new Uint8Array(bits);
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', asBuffer(data))));
}

export function fingerprintFromKeyBytes(keyBytes: Uint8Array): Promise<string> {
  return sha256Hex(keyBytes).then(hash => hash.slice(0, 16).match(/.{2}/g)!.join(':'));
}

async function wrappingKey(passphrase: string, kdf: StoredKeyring['kdf'], usage: KeyUsage[]): Promise<CryptoKey> {
  const raw = await deriveKeyBytes(passphrase, domainSalt(KEK_DOMAIN, fromHex(kdf.salt)), kdf.iterations);
  try {
    return await crypto.subtle.importKey('raw', asBuffer(raw), { name: 'AES-GCM' }, false, usage);
  } finally {
    raw.fill(0);
  }
}

/** Wrap an existing vault key under a passphrase, with a fresh salt and nonce. */
export async function wrapVaultKey(
  passphrase: string,
  key: Uint8Array,
  fixed?: { salt: Uint8Array; nonce: Uint8Array }
): Promise<StoredKeyring> {
  if (key.length !== KEY_LEN) throw new Error('Invalid vault key length');
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const nonce = fixed?.nonce ?? crypto.getRandomValues(new Uint8Array(12));
  const kdf = { algorithm: KDF_NAME, iterations: PBKDF2_ITERATIONS, salt: toHex(salt) };
  const wrapper = await wrappingKey(passphrase, kdf, ['encrypt']);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: asBuffer(nonce), additionalData: asBuffer(new TextEncoder().encode(KEYRING_AAD)) },
      wrapper,
      asBuffer(key)
    )
  );
  return {
    version: KEYRING_VERSION,
    kdf,
    wrappedKey: { nonce: toHex(nonce), ciphertext: toHex(ciphertext) },
    keyFingerprint: await fingerprintFromKeyBytes(key),
  };
}

export async function createKeyring(passphrase: string): Promise<{ keyring: StoredKeyring; key: Uint8Array }> {
  const key = crypto.getRandomValues(new Uint8Array(KEY_LEN));
  return { keyring: await wrapVaultKey(passphrase, key), key };
}

/** Thrown for a wrong passphrase or changed data. Callers show "Incorrect passphrase". */
export class KeyringUnwrapError extends Error {}

export async function unwrapVaultKey(keyring: StoredKeyring, passphrase: string): Promise<Uint8Array> {
  if (
    keyring.version !== KEYRING_VERSION
    || keyring.kdf.algorithm !== KDF_NAME
    || !Number.isInteger(keyring.kdf.iterations)
    || keyring.kdf.iterations <= 0
  ) {
    throw new Error('Vault keyring is not supported or is corrupted');
  }
  const ciphertext = fromHex(keyring.wrappedKey.ciphertext);
  const nonce = fromHex(keyring.wrappedKey.nonce);
  if (ciphertext.length !== WRAPPED_LEN || nonce.length !== 12) {
    throw new Error('Vault keyring is corrupted');
  }
  const wrapper = await wrappingKey(passphrase, keyring.kdf, ['decrypt']);
  let key: Uint8Array;
  try {
    key = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: asBuffer(nonce), additionalData: asBuffer(new TextEncoder().encode(KEYRING_AAD)) },
        wrapper,
        asBuffer(ciphertext)
      )
    );
  } catch {
    throw new KeyringUnwrapError('Incorrect passphrase');
  }
  if ((await fingerprintFromKeyBytes(key)) !== keyring.keyFingerprint) {
    key.fill(0);
    throw new KeyringUnwrapError('Incorrect passphrase');
  }
  return key;
}

async function recoveryCheck(key: Uint8Array): Promise<Uint8Array> {
  const prefix = new TextEncoder().encode(RECOVERY_CHECK_DOMAIN);
  const data = new Uint8Array(prefix.length + key.length);
  data.set(prefix, 0);
  data.set(key, prefix.length);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', asBuffer(data))).slice(0, 2);
}

/** `CBRK1-XXXXX-XXXXX-...`: Crockford base32 of the 32-byte key and a 2-byte check, in groups of five. */
export async function encodeRecoveryKey(key: Uint8Array): Promise<string> {
  if (key.length !== KEY_LEN) throw new Error('Invalid vault key length');
  const bytes = new Uint8Array(KEY_LEN + 2);
  bytes.set(key, 0);
  bytes.set(await recoveryCheck(key), KEY_LEN);
  let text = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += CROCKFORD[(acc >> bits) & 31];
    }
  }
  if (bits > 0) text += CROCKFORD[(acc << (5 - bits)) & 31];
  return `${RECOVERY_PREFIX}-${text.match(/.{1,5}/g)!.join('-')}`;
}

/** Accepts any case, spaces or dashes, and the usual look-alikes (O for 0, I and L for 1). */
export async function decodeRecoveryKey(text: string): Promise<Uint8Array> {
  const invalid = () => new Error('That is not a valid recovery key. Check it for typos.');
  const cleaned = text.replace(/[\s-]/g, '').toUpperCase();
  if (!cleaned.startsWith(RECOVERY_PREFIX)) throw invalid();
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const raw of cleaned.slice(RECOVERY_PREFIX.length)) {
    const c = raw === 'O' ? '0' : raw === 'I' || raw === 'L' ? '1' : raw;
    const value = CROCKFORD.indexOf(c);
    if (value < 0) throw invalid();
    acc = ((acc << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  if (out.length !== KEY_LEN + 2 || (acc & ((1 << bits) - 1)) !== 0) throw invalid();
  const key = Uint8Array.from(out.slice(0, KEY_LEN));
  const check = await recoveryCheck(key);
  if (check[0] !== out[KEY_LEN] || check[1] !== out[KEY_LEN + 1]) throw invalid();
  return key;
}
