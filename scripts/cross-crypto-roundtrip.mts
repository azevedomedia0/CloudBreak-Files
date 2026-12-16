/**
 * Cross-test: Web Crypto ↔ Rust AES-256-GCM / PBKDF2 format.
 *
 * Reads tests/fixtures/crypto-interop.json (produced by Rust), then:
 *  1. Re-encrypts with the same salt/nonce and asserts ciphertext matches Rust
 *  2. Decrypts Rust passphrase + session payloads with Web Crypto
 *  3. Re-derives the vault verifier hash and session key fingerprint
 *
 * Run: npx tsx scripts/cross-crypto-roundtrip.mts
 * Or:  npm run test:crypto
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  decodeRecoveryKey,
  encodeRecoveryKey,
  unwrapVaultKey,
  wrapVaultKey,
  type StoredKeyring,
} from '../src/services/vaultKeyring.ts';

const PBKDF2_ITERATIONS = 600_000;
const VERIFIER_DOMAIN = 'aethercloud-vault-verifier';
const SESSION_KEY_DOMAIN = 'aethercloud-file-session';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(__dirname, '..', 'tests', 'fixtures', 'crypto-interop.json');
const streamFixturePath = join(__dirname, '..', 'tests', 'fixtures', 'stream-format.json');

interface EncryptedAsset {
  ciphertext: string;
  nonce: string;
  salt: string;
  keyFingerprint: string;
  sha256Checksum: string;
}

interface Fixture {
  passphrase: string;
  plaintext: string;
  plaintextHex: string;
  saltHex: string;
  nonceHex: string;
  pbkdf2Iterations: number;
  passphraseEncrypt: EncryptedAsset;
  sessionEncrypt: EncryptedAsset;
  sessionKeyFingerprint: string;
  verifier: { iterations: number; salt: string; hash: string };
  keyring: {
    passphrase: string;
    vaultKeyHex: string;
    saltHex: string;
    nonceHex: string;
    keyring: StoredKeyring;
    recoveryKey: string;
  };
}

interface StreamFixture {
  keyHex: string;
  plaintextHex: string;
  v1: { fileHex: string };
  v2: { saltHex: string; chunkSize: number; fileHex: string };
}

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

const fromHex = (hex: string): Uint8Array => {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) {
    throw new Error(`Invalid hex: ${hex.slice(0, 32)}…`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
};

const asBuffer = (bytes: Uint8Array): BufferSource => bytes as unknown as BufferSource;

function domainSalt(domain: string, salt: Uint8Array): Uint8Array {
  const domainBytes = new TextEncoder().encode(domain);
  const out = new Uint8Array(domainBytes.length + salt.length);
  out.set(domainBytes, 0);
  out.set(salt, domainBytes.length);
  return out;
}

async function deriveKeyBytes(passphrase: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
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

async function sha256Hex(data: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', asBuffer(data))));
}

async function fingerprint(keyBytes: Uint8Array): Promise<string> {
  const hash = await sha256Hex(keyBytes);
  return hash.slice(0, 16).match(/.{2}/g)!.join(':');
}

async function aesEncrypt(
  data: Uint8Array,
  keyBytes: Uint8Array,
  nonce: Uint8Array
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', asBuffer(keyBytes), { name: 'AES-GCM' }, false, [
    'encrypt',
  ]);
  return new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: asBuffer(nonce) }, key, asBuffer(data))
  );
}

async function aesDecrypt(
  ciphertext: Uint8Array,
  keyBytes: Uint8Array,
  nonce: Uint8Array
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', asBuffer(keyBytes), { name: 'AES-GCM' }, false, [
    'decrypt',
  ]);
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: asBuffer(nonce) }, key, asBuffer(ciphertext))
  );
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
};

const u32be = (n: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
};

/**
 * Decrypt a CBSTRM02 file (see `encrypt_file_stream` in src-tauri/src/crypto.rs):
 * header = "CBSTRM02" | salt[16] | chunkSize u32 BE; file key = HKDF-SHA256(key, salt, "CBSTRM02-file-key" | header);
 * chunk nonce = 7 zero bytes | index u32 BE | final u8; chunk AAD = header | index u32 BE | final u8.
 */
async function decryptStreamV2(file: Uint8Array, keyBytes: Uint8Array): Promise<Uint8Array> {
  const HEADER_LEN = 28;
  const header = file.subarray(0, HEADER_LEN);
  if (new TextDecoder().decode(header.subarray(0, 8)) !== 'CBSTRM02') throw new Error('bad magic');
  const salt = header.subarray(8, 24);
  const chunkSize = new DataView(header.buffer, header.byteOffset + 24, 4).getUint32(0, false);
  const ctMax = chunkSize + 16;
  const body = file.length - HEADER_LEN;
  if (chunkSize === 0 || body < 16) throw new Error('invalid stream');
  const count = Math.ceil(body / ctMax);
  const lastLen = body - (count - 1) * ctMax;
  if (lastLen < 16) throw new Error('invalid stream');

  const hkdfKey = await crypto.subtle.importKey('raw', asBuffer(keyBytes), 'HKDF', false, ['deriveBits']);
  const fileKeyBits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: asBuffer(salt),
      info: asBuffer(concat(new TextEncoder().encode('CBSTRM02-file-key'), header)),
    },
    hkdfKey,
    256
  );
  const fileKey = await crypto.subtle.importKey('raw', fileKeyBits, { name: 'AES-GCM' }, false, ['decrypt']);

  const parts: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const isFinal = i === count - 1;
    const start = HEADER_LEN + i * ctMax;
    const ct = file.subarray(start, start + (isFinal ? lastLen : ctMax));
    const flag = new Uint8Array([isFinal ? 1 : 0]);
    const nonce = concat(new Uint8Array(7), u32be(i), flag);
    const aad = concat(header, u32be(i), flag);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: asBuffer(nonce), additionalData: asBuffer(aad) },
      fileKey,
      asBuffer(ct)
    );
    parts.push(new Uint8Array(plain));
  }
  return concat(...parts);
}

function assertEq(label: string, actual: string, expected: string): void {
  if (actual !== expected) {
    throw new Error(`${label}\n  expected: ${expected}\n  actual:   ${actual}`);
  }
}

function assertBytesEq(label: string, actual: Uint8Array, expected: Uint8Array): void {
  assertEq(label, toHex(actual), toHex(expected));
}

async function main(): Promise<void> {
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as Fixture;
  const salt = fromHex(fixture.saltHex);
  const nonce = fromHex(fixture.nonceHex);
  const plain = new TextEncoder().encode(fixture.plaintext);
  const iterations = fixture.pbkdf2Iterations || PBKDF2_ITERATIONS;

  console.log('Cross-crypto round-trip (Web Crypto ↔ Rust fixtures)');
  console.log(`  fixture: ${fixturePath}`);
  console.log(`  plaintext: ${JSON.stringify(fixture.plaintext)}`);

  // —— Passphrase encrypt: Web must match Rust ciphertext byte-for-byte ——
  const passKey = await deriveKeyBytes(fixture.passphrase, salt, iterations);
  const passCipher = await aesEncrypt(plain, passKey, nonce);
  assertEq('passphrase ciphertext', toHex(passCipher), fixture.passphraseEncrypt.ciphertext);
  assertEq(
    'passphrase key fingerprint',
    await fingerprint(passKey),
    fixture.passphraseEncrypt.keyFingerprint
  );
  assertEq('passphrase sha256', await sha256Hex(plain), fixture.passphraseEncrypt.sha256Checksum);
  console.log('  ✓ Web Crypto passphrase encrypt matches Rust ciphertext');

  // —— Passphrase decrypt: Web decrypts Rust payload ——
  const passPlain = await aesDecrypt(
    fromHex(fixture.passphraseEncrypt.ciphertext),
    passKey,
    fromHex(fixture.passphraseEncrypt.nonce)
  );
  assertBytesEq('passphrase decrypt', passPlain, plain);
  console.log('  ✓ Web Crypto decrypts Rust passphrase payload');

  // —— Session key: domain-separated from verifier ——
  const sessionKey = await deriveKeyBytes(
    fixture.passphrase,
    domainSalt(SESSION_KEY_DOMAIN, salt),
    iterations
  );
  assertEq('session key fingerprint', await fingerprint(sessionKey), fixture.sessionKeyFingerprint);
  const sessionCipher = await aesEncrypt(plain, sessionKey, nonce);
  assertEq('session ciphertext', toHex(sessionCipher), fixture.sessionEncrypt.ciphertext);
  console.log('  ✓ Web Crypto session encrypt matches Rust ciphertext');

  const sessionPlain = await aesDecrypt(
    fromHex(fixture.sessionEncrypt.ciphertext),
    sessionKey,
    fromHex(fixture.sessionEncrypt.nonce)
  );
  assertBytesEq('session decrypt', sessionPlain, plain);
  console.log('  ✓ Web Crypto decrypts Rust session payload');

  // —— Session and passphrase keys must differ ——
  if (toHex(sessionKey) === toHex(passKey)) {
    throw new Error('session key must not equal passphrase-derived file salt key');
  }
  console.log('  ✓ Session key ≠ passphrase key (domain separation)');

  // —— Vault verifier hash ——
  const verifierKey = await deriveKeyBytes(
    fixture.passphrase,
    domainSalt(VERIFIER_DOMAIN, fromHex(fixture.verifier.salt)),
    fixture.verifier.iterations
  );
  assertEq('verifier hash', toHex(verifierKey), fixture.verifier.hash);
  console.log('  ✓ Web Crypto verifier hash matches Rust');

  // —— Wrong passphrase must fail decrypt ——
  const wrongKey = await deriveKeyBytes('wrong passphrase!!', salt, iterations);
  let failed = false;
  try {
    await aesDecrypt(fromHex(fixture.passphraseEncrypt.ciphertext), wrongKey, nonce);
  } catch {
    failed = true;
  }
  if (!failed) throw new Error('wrong passphrase should fail decrypt');
  console.log('  ✓ Wrong passphrase fails decrypt');

  // —— Streamed file format (CBSTRM02) ——
  const stream = JSON.parse(readFileSync(streamFixturePath, 'utf8')) as StreamFixture;
  const streamKey = fromHex(stream.keyHex);
  const streamFile = fromHex(stream.v2.fileHex);
  assertBytesEq('CBSTRM02 decrypt', await decryptStreamV2(streamFile, streamKey), fromHex(stream.plaintextHex));
  console.log('  ✓ Web Crypto decrypts Rust CBSTRM02 stream fixture');

  const rejects = async (label: string, bytes: Uint8Array, k: Uint8Array = streamKey): Promise<void> => {
    try {
      await decryptStreamV2(bytes, k);
    } catch {
      return;
    }
    throw new Error(`${label}: tampered CBSTRM02 stream was accepted`);
  };
  const ctMax = stream.v2.chunkSize + 16;
  const chunk = (i: number): Uint8Array => streamFile.subarray(28 + i * ctMax, 28 + (i + 1) * ctMax);
  await rejects('drop last chunk', streamFile.subarray(0, 28 + 2 * ctMax));
  await rejects('swap chunks 0 and 1', concat(streamFile.subarray(0, 28), chunk(1), chunk(0), streamFile.subarray(28 + 2 * ctMax)));
  await rejects('duplicate chunk 0', concat(streamFile.subarray(0, 28), chunk(0), chunk(0), streamFile.subarray(28 + 2 * ctMax)));
  const flipped = streamFile.slice();
  flipped[30] ^= 1;
  await rejects('bit flip', flipped);
  await rejects('wrong key', streamFile, new Uint8Array(32).fill(9));
  console.log('  ✓ Web Crypto rejects truncated, reordered, duplicated, flipped and wrong-key CBSTRM02 streams');
  // —— Vault keyring (vault key wrapped by the passphrase) and recovery key text ——
  const kr = fixture.keyring;
  const vaultKey = fromHex(kr.vaultKeyHex);
  const unwrapped = await unwrapVaultKey(kr.keyring, kr.passphrase);
  assertBytesEq('keyring unwrap', unwrapped, vaultKey);
  console.log('  ✓ Web Crypto unwraps the Rust keyring');

  const rewrapped = await wrapVaultKey(kr.passphrase, vaultKey, {
    salt: fromHex(kr.saltHex),
    nonce: fromHex(kr.nonceHex),
  });
  assertEq('keyring ciphertext', rewrapped.wrappedKey.ciphertext, kr.keyring.wrappedKey.ciphertext);
  assertEq('keyring fingerprint', rewrapped.keyFingerprint, kr.keyring.keyFingerprint);
  console.log('  ✓ Web Crypto wraps the vault key to the same bytes as Rust');

  assertEq('recovery key text', await encodeRecoveryKey(vaultKey), kr.recoveryKey);
  assertBytesEq('recovery key decode', await decodeRecoveryKey(kr.recoveryKey), vaultKey);
  assertBytesEq(
    'recovery key decode (lowercase, spaces)',
    await decodeRecoveryKey(kr.recoveryKey.toLowerCase().replace(/-/g, ' ')),
    vaultKey
  );
  console.log('  ✓ Recovery key text matches Rust and decodes forgivingly');

  let keyringWrongFailed = false;
  try {
    await unwrapVaultKey(kr.keyring, 'wrong passphrase!!');
  } catch {
    keyringWrongFailed = true;
  }
  if (!keyringWrongFailed) throw new Error('wrong passphrase should fail keyring unwrap');
  const tampered = { ...kr.keyring, wrappedKey: { ...kr.keyring.wrappedKey, ciphertext: `00${kr.keyring.wrappedKey.ciphertext.slice(2)}` } };
  let tamperFailed = false;
  try {
    await unwrapVaultKey(tampered, kr.passphrase);
  } catch {
    tamperFailed = true;
  }
  if (!tamperFailed) throw new Error('tampered keyring should fail unwrap');
  let typoFailed = false;
  try {
    await decodeRecoveryKey(kr.recoveryKey.slice(0, -1) + (kr.recoveryKey.endsWith('A') ? 'B' : 'A'));
  } catch {
    typoFailed = true;
  }
  if (!typoFailed) throw new Error('mistyped recovery key should be rejected');
  console.log('  ✓ Wrong passphrase, tampered keyring and mistyped recovery key all fail');

  passKey.fill(0);
  sessionKey.fill(0);
  wrongKey.fill(0);
  verifierKey.fill(0);

  console.log('\nAll cross-crypto checks passed.');
}

main().catch(err => {
  console.error('\nCross-crypto FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
