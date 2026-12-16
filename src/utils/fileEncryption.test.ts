import { describe, expect, it } from 'vitest';
import type { EncryptionInfo } from '../types';
import { clearEncryption, encryptionFromAsset, hasEncryptedPayload } from './fileEncryption';

const asset = {
  ciphertext: 'AAAA',
  nonce: 'bm9uY2U=',
  salt: 'c2FsdA==',
  keyFingerprint: 'abcd1234',
  sha256Checksum: 'f'.repeat(64),
};

describe('encryptionFromAsset', () => {
  it('copies the crypto parameters and remembers the original mime type', () => {
    const info = encryptionFromAsset(asset, 'image/png');
    expect(info).toMatchObject({
      isEncrypted: true,
      algorithm: 'AES-256-GCM',
      keyFingerprint: asset.keyFingerprint,
      checksumSha256: asset.sha256Checksum,
      nonce: asset.nonce,
      salt: asset.salt,
      originalMimeType: 'image/png',
    });
    expect(Number.isNaN(Date.parse(info.encryptedAt ?? ''))).toBe(false);
  });

  it('never carries the ciphertext into the metadata', () => {
    expect(JSON.stringify(encryptionFromAsset(asset, 'text/plain'))).not.toContain(asset.ciphertext);
  });
});

describe('hasEncryptedPayload', () => {
  it('is true for nonce+salt payloads and streamed files', () => {
    expect(hasEncryptedPayload(encryptionFromAsset(asset, 'text/plain'))).toBe(true);
    const streamed = { ...clearEncryption('x'), isEncrypted: true, streamCipherPath: '/tmp/a.cbenc' } as EncryptionInfo;
    expect(hasEncryptedPayload(streamed)).toBe(true);
  });

  it('is false for a bare encrypted flag with no payload', () => {
    const flagOnly = { ...clearEncryption('x'), isEncrypted: true } as EncryptionInfo;
    expect(hasEncryptedPayload(flagOnly)).toBe(false);
  });

  it('is false for unencrypted files', () => {
    expect(hasEncryptedPayload(clearEncryption('x'))).toBe(false);
  });
});

describe('clearEncryption', () => {
  it('marks a file as not encrypted but keeps its checksum', () => {
    expect(clearEncryption('abc')).toMatchObject({ isEncrypted: false, checksumSha256: 'abc' });
  });
});
