/**
 * Vault encryption for cloud uploads.
 *
 * A file uploaded while the vault is unlocked is sealed with the session key and stored as
 * `<name>.cbenc`. The container is self-describing, so the file can be opened again from the
 * provider alone: `CBCLOUD1 | saltLen | salt | nonceLen | nonce | ciphertext`.
 * (Local files use the separate CBSTRM01 streaming format.)
 */

import { rustBridge } from '../services/rustBridge';

export const CLOUD_CONTAINER_MAGIC = 'CBCLOUD1';
export const CLOUD_CONTAINER_EXTENSION = '.cbenc';

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) throw new Error('Invalid hex string');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function packCloudContainer(salt: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  if (salt.length > 255 || nonce.length > 255) throw new Error('Salt or nonce is too long');
  const magic = new TextEncoder().encode(CLOUD_CONTAINER_MAGIC);
  const out = new Uint8Array(magic.length + 1 + salt.length + 1 + nonce.length + ciphertext.length);
  let at = 0;
  out.set(magic, at); at += magic.length;
  out[at++] = salt.length;
  out.set(salt, at); at += salt.length;
  out[at++] = nonce.length;
  out.set(nonce, at); at += nonce.length;
  out.set(ciphertext, at);
  return out;
}

export function isCloudContainer(bytes: Uint8Array): boolean {
  const magic = new TextEncoder().encode(CLOUD_CONTAINER_MAGIC);
  return bytes.length > magic.length && magic.every((b, i) => bytes[i] === b);
}

export function unpackCloudContainer(bytes: Uint8Array): { salt: Uint8Array; nonce: Uint8Array; ciphertext: Uint8Array } {
  if (!isCloudContainer(bytes)) throw new Error('This is not a CloudBreak vault file');
  let at = CLOUD_CONTAINER_MAGIC.length;
  const saltLen = bytes[at++];
  const salt = bytes.slice(at, at + saltLen); at += saltLen;
  const nonceLen = bytes[at++];
  const nonce = bytes.slice(at, at + nonceLen); at += nonceLen;
  if (salt.length !== saltLen || nonce.length !== nonceLen || at > bytes.length) {
    throw new Error('The vault file is truncated');
  }
  return { salt, nonce, ciphertext: bytes.slice(at) };
}

/** Seal bytes with the vault session key. The vault must be unlocked and the data within the session size limit. */
export async function sealForCloud(plain: Uint8Array): Promise<{ container: Uint8Array; keyFingerprint: string; sha256: string }> {
  const asset = await rustBridge.encryptWithSession(plain);
  return {
    container: packCloudContainer(hexToBytes(asset.salt), hexToBytes(asset.nonce), hexToBytes(asset.ciphertext)),
    keyFingerprint: asset.keyFingerprint,
    sha256: asset.sha256Checksum,
  };
}

export async function openFromCloud(container: Uint8Array): Promise<Uint8Array> {
  const { salt, nonce, ciphertext } = unpackCloudContainer(container);
  return rustBridge.decryptWithSession({
    ciphertext: bytesToHex(ciphertext),
    nonce: bytesToHex(nonce),
    salt: bytesToHex(salt),
  });
}

/** `report.pdf` becomes `report.pdf.cbenc`; and back. */
export function cloudContainerName(name: string): string {
  return `${name}${CLOUD_CONTAINER_EXTENSION}`;
}

export function plainNameFromContainer(name: string): string {
  return name.toLowerCase().endsWith(CLOUD_CONTAINER_EXTENSION) ? name.slice(0, -CLOUD_CONTAINER_EXTENSION.length) : name;
}
