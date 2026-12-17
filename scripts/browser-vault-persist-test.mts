/**
 * Browser vault test: persistence across a simulated reload, the keyring, change passphrase,
 * recovery key, and legacy (verifier-only) vault compatibility.
 * Run: npx tsx scripts/browser-vault-persist-test.mts
 */

import { webcrypto } from 'node:crypto';

// Node needs Web Crypto + a localStorage stand-in before importing the bridge.
const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
} as Storage;

if (!(globalThis as { crypto?: Crypto }).crypto) {
  (globalThis as { crypto: Crypto }).crypto = webcrypto as unknown as Crypto;
}

const { clearBrowserVault, loadBrowserVault, saveBrowserVault, browserVaultStorageKey } = await import(
  '../src/services/browserVaultStore.ts'
);
const { rustBridge } = await import('../src/services/rustBridge.ts');
const { decodeRecoveryKey, deriveKeyBytes, domainSalt, encodeRecoveryKey, toHex } = await import(
  '../src/services/vaultKeyring.ts'
);

const PASS = 'correct horse battery';
const NEW_PASS = 'a brand new passphrase';
const KEY = browserVaultStorageKey();

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function rejects(task: () => Promise<unknown>, contains?: string): Promise<void> {
  try {
    await task();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (contains && !message.includes(contains)) {
      throw new Error(`expected error containing "${contains}", got "${message}"`);
    }
    return;
  }
  throw new Error('expected the call to fail');
}

/** Simulate closing the app: drop memory, keep localStorage. */
async function reload(): Promise<void> {
  await rustBridge.lockVault();
  rustBridge.resetBrowserVaultMemoryForTests();
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (s: string) => new TextEncoder().encode(s);

clearBrowserVault();
assert(loadBrowserVault() === null, 'expected empty store');

// —— First unlock creates a keyring vault and returns the recovery key once ——
const first = await rustBridge.unlockVault(PASS);
const recoveryKey = first.recoveryKey ?? '';
assert(first.created && recoveryKey.startsWith('CBRK1-'), 'first unlock should create a vault and return a recovery key');
const saved = loadBrowserVault();
assert(saved && 'version' in saved && saved.version === 2, 'keyring was not persisted after first unlock');
assert(saved.kdf.iterations === 600_000, `bad iterations: ${saved.kdf.iterations}`);
const raw = store.get(KEY)!;
assert(!raw.includes(PASS), 'passphrase leaked into storage');
assert(!raw.toLowerCase().includes(toHex(await decodeRecoveryKey(recoveryKey))), 'plain vault key leaked into storage');
console.log('  ✓ first unlock creates a keyring vault and returns a recovery key (no secrets in storage)');

const file1 = await rustBridge.encryptWithSession(bytes('first file'));

// —— Reload, right and wrong passphrase ——
await reload();
assert(!(await rustBridge.isVaultUnlocked()), 'should be locked after reload');
assert(rustBridge.hasVaultConfigured(), 'hasVaultConfigured should be true after reload');
const again = await rustBridge.unlockVault(PASS);
assert(!again.created && !again.recoveryKey, 'later unlocks must not create a vault or return a recovery key');
assert(text(await rustBridge.decryptWithSession(file1)) === 'first file', 'file unreadable after reload');
console.log('  ✓ unlock after simulated reload succeeds and reads files from before');

await reload();
await rejects(() => rustBridge.unlockVault('wrong passphrase!!'), 'Incorrect passphrase');
console.log('  ✓ wrong passphrase rejected against the persisted keyring');

// —— Change passphrase keeps old files readable ——
await rustBridge.unlockVault(PASS);
await rejects(() => rustBridge.changeVaultPassphrase('not the passphrase', NEW_PASS), 'Incorrect passphrase');
await rejects(() => rustBridge.changeVaultPassphrase(PASS, 'short'), 'at least 8');
assert(store.get(KEY) === raw, 'failed change attempts must not touch storage');
await rustBridge.changeVaultPassphrase(PASS, NEW_PASS);
assert(store.get(`${KEY}.bak`) === raw, 'previous vault entry should be kept as a backup');
await reload();
await rejects(() => rustBridge.unlockVault(PASS), 'Incorrect passphrase');
await rustBridge.unlockVault(NEW_PASS);
assert(text(await rustBridge.decryptWithSession(file1)) === 'first file', 'file unreadable after changing passphrase');
assert((await rustBridge.getRecoveryKey(NEW_PASS)) === recoveryKey, 'recovery key must not change with the passphrase');
await rejects(() => rustBridge.getRecoveryKey(PASS), 'Incorrect passphrase');
console.log('  ✓ change passphrase re-wraps the key: old files stay readable, old passphrase stops working');

// —— Recovery after the vault data is lost (browser data cleared) ——
const current = store.get(KEY)!;
await reload();
store.clear();
assert(!rustBridge.hasVaultConfigured(), 'vault should look missing after clearing storage');
await rejects(() => rustBridge.recoverVault(recoveryKey.slice(0, -4), NEW_PASS), 'valid recovery key');
const typo = recoveryKey.slice(0, -2) + (recoveryKey.endsWith('AA') ? 'BB' : 'AA');
await rejects(() => rustBridge.recoverVault(typo, NEW_PASS), 'valid recovery key');
assert(store.size === 0, 'a bad recovery key must not write anything');
await rejects(() => rustBridge.recoverVault(recoveryKey, 'short'), 'at least 8');
await rustBridge.recoverVault(recoveryKey.toLowerCase().replace(/-/g, ' '), PASS);
assert(await rustBridge.isVaultUnlocked(), 'recover should unlock');
assert(text(await rustBridge.decryptWithSession(file1)) === 'first file', 'file unreadable after recovery');
await reload();
await rustBridge.unlockVault(PASS);
assert(text(await rustBridge.decryptWithSession(file1)) === 'first file', 'file unreadable after unlock following recovery');
console.log('  ✓ recovery key rebuilds the vault after storage is cleared; old files decrypt');

// —— A recovery key for a different vault never replaces an existing keyring ——
await reload();
store.clear();
store.set(KEY, current);
const otherKey = await encodeRecoveryKey(webcrypto.getRandomValues(new Uint8Array(32)));
await rejects(() => rustBridge.recoverVault(otherKey, NEW_PASS), 'does not belong');
assert(store.get(KEY) === current, 'a mismatched recovery key must not change storage');
console.log('  ✓ recovery key from another vault is refused and changes nothing');

// —— Corrupt storage is an error, never silently replaced ——
store.set(KEY, '{not json');
rustBridge.resetBrowserVaultMemoryForTests();
await rejects(() => rustBridge.unlockVault(PASS), 'corrupted');
assert(store.get(KEY) === '{not json', 'unlock must not replace corrupt data');
for (const bad of [
  '{}',
  JSON.stringify({ ...JSON.parse(current), wrappedKey: { nonce: '00', ciphertext: '00' } }),
  JSON.stringify({ iterations: 1, salt: '00', hash: '00' }),
]) {
  store.set(KEY, bad);
  let failed = false;
  try { loadBrowserVault(); } catch { failed = true; }
  assert(failed, `corrupt vault should throw: ${bad.slice(0, 40)}`);
}
store.set(KEY, JSON.stringify({ ...JSON.parse(current), version: 99 }));
await rejects(async () => loadBrowserVault(), 'newer version');
console.log('  ✓ corrupt or unsupported vault data is an error (not silently replaced)');

// Corrupt data can be replaced only through recovery, and a copy is kept.
store.set(KEY, '{not json');
rustBridge.resetBrowserVaultMemoryForTests();
await rustBridge.recoverVault(recoveryKey, PASS);
assert(
  [...store.entries()].some(([k, v]) => k.startsWith(`${KEY}.replaced-`) && v === '{not json'),
  'recovery should keep a copy of the replaced data',
);
assert(text(await rustBridge.decryptWithSession(file1)) === 'first file', 'file unreadable after recovering over corrupt data');
console.log('  ✓ recovery replaces corrupt data only after keeping a copy');

// —— Legacy vault (verifier only, as written by earlier versions) ——
await reload();
store.clear();
const salt = webcrypto.getRandomValues(new Uint8Array(16));
const hash = toHex(await deriveKeyBytes(PASS, domainSalt('aethercloud-vault-verifier', salt), 600_000));
saveBrowserVault({ iterations: 600_000, salt: toHex(salt), hash });
const legacyKeyBytes = await deriveKeyBytes(PASS, domainSalt('aethercloud-file-session', salt), 600_000);
// A file encrypted by the old code path: AES-GCM under the derived key, random unused salt in the header.
const legacyNonce = webcrypto.getRandomValues(new Uint8Array(12));
const rawKey = new ArrayBuffer(legacyKeyBytes.byteLength);
new Uint8Array(rawKey).set(legacyKeyBytes);
const legacyKey = await webcrypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
const legacyCipher = new Uint8Array(
  await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: legacyNonce }, legacyKey, bytes('legacy file')),
);
const legacyAsset = {
  ciphertext: toHex(legacyCipher),
  nonce: toHex(legacyNonce),
  salt: toHex(webcrypto.getRandomValues(new Uint8Array(16))),
};

const legacyUnlock = await rustBridge.unlockVault(PASS);
assert(!legacyUnlock.created, 'legacy vault must unlock, not be recreated');
assert(text(await rustBridge.decryptWithSession(legacyAsset)) === 'legacy file', 'legacy file unreadable');
assert(!('version' in loadBrowserVault()!), 'unlocking must not rewrite a legacy vault');
await reload();
await rejects(() => rustBridge.unlockVault('wrong passphrase!!'), 'Incorrect passphrase');
console.log('  ✓ legacy vault still unlocks and reads files encrypted by earlier versions');

await rustBridge.unlockVault(PASS);
const legacyRecovery = await rustBridge.getRecoveryKey(PASS);
await rustBridge.changeVaultPassphrase(PASS, NEW_PASS);
assert('version' in loadBrowserVault()!, 'changing the passphrase should upgrade a legacy vault to a keyring');
await reload();
await rustBridge.unlockVault(NEW_PASS);
assert(text(await rustBridge.decryptWithSession(legacyAsset)) === 'legacy file', 'legacy file unreadable after passphrase change');
console.log('  ✓ legacy vault: change passphrase upgrades it and keeps old files readable');

await reload();
store.clear();
await rustBridge.recoverVault(legacyRecovery, PASS);
assert(text(await rustBridge.decryptWithSession(legacyAsset)) === 'legacy file', 'legacy file unreadable after recovery');
console.log('  ✓ legacy vault: recovery key rebuilds access after data loss');

clearBrowserVault();
console.log('\nBrowser vault checks passed.');
