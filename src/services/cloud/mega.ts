import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  accountIdForProvider,
  defaultEndpoint,
  ProviderAccountInfo,
  ProviderCredentials,
  ProviderSyncResult,
  RemoteEntry,
} from './types';

const HASHCASH_REPEATS = 262144;
const HASHCASH_SLOT = 48;

function b64decode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/').replace(/,/g, '');
  const padded = normalized + '==='.slice((normalized.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function b64encode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

const SBOX = new Uint8Array([
  99,124,119,123,242,107,111,197,48,1,103,43,254,215,171,118,202,130,201,125,250,89,71,240,173,212,162,175,156,164,114,192,183,253,147,38,54,63,247,204,52,165,229,241,113,216,49,21,4,199,35,195,24,150,5,154,7,18,128,226,235,39,178,117,9,131,44,26,27,110,90,160,82,59,214,179,41,227,47,132,83,209,0,237,32,252,177,91,106,203,190,57,74,76,88,207,208,239,170,251,67,77,51,133,69,249,2,127,80,60,159,168,81,163,64,143,146,157,56,245,188,182,218,33,16,255,243,210,205,12,19,236,95,151,68,23,196,167,126,61,100,93,25,115,96,129,79,220,34,42,144,136,70,238,184,20,222,94,11,219,224,50,58,10,73,6,36,92,194,211,172,98,145,149,228,121,231,200,55,109,141,213,78,169,108,86,244,234,101,122,174,8,186,120,37,46,28,166,180,198,232,221,116,31,75,189,139,138,112,62,181,102,72,3,246,14,97,53,87,185,134,193,29,158,225,248,152,17,105,217,142,148,155,30,135,233,206,85,40,223,140,161,137,13,191,230,66,104,65,153,45,15,176,84,187,22,
]);
const INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;

function xtime(value: number): number {
  return ((value << 1) ^ ((value & 0x80) ? 0x1b : 0)) & 0xff;
}

function mul(a: number, b: number): number {
  let result = 0;
  let left = a;
  let right = b;
  while (right) {
    if (right & 1) result ^= left;
    left = xtime(left);
    right >>= 1;
  }
  return result & 0xff;
}

function expandKey(key: Uint8Array): Uint8Array {
  const out = new Uint8Array(176);
  out.set(key);
  let rcon = 1;
  for (let i = 16; i < 176; i += 4) {
    let t0 = out[i - 4], t1 = out[i - 3], t2 = out[i - 2], t3 = out[i - 1];
    if (i % 16 === 0) {
      const tmp = t0;
      t0 = SBOX[t1] ^ rcon;
      t1 = SBOX[t2];
      t2 = SBOX[t3];
      t3 = SBOX[tmp];
      rcon = xtime(rcon);
    }
    out[i] = out[i - 16] ^ t0;
    out[i + 1] = out[i - 15] ^ t1;
    out[i + 2] = out[i - 14] ^ t2;
    out[i + 3] = out[i - 13] ^ t3;
  }
  return out;
}

function aesBlock(input: Uint8Array, roundKeys: Uint8Array, encrypt: boolean): Uint8Array {
  const state = new Uint8Array(input);
  const addRound = (round: number) => {
    for (let i = 0; i < 16; i++) state[i] ^= roundKeys[round * 16 + i];
  };
  if (encrypt) {
    addRound(0);
    for (let round = 1; round <= 10; round++) {
      for (let i = 0; i < 16; i++) state[i] = SBOX[state[i]];
      const t = state.slice();
      state[1] = t[5]; state[5] = t[9]; state[9] = t[13]; state[13] = t[1];
      state[2] = t[10]; state[6] = t[14]; state[10] = t[2]; state[14] = t[6];
      state[3] = t[15]; state[7] = t[3]; state[11] = t[7]; state[15] = t[11];
      if (round < 10) {
        for (let c = 0; c < 4; c++) {
          const i = c * 4;
          const a0 = state[i], a1 = state[i + 1], a2 = state[i + 2], a3 = state[i + 3];
          state[i] = xtime(a0) ^ xtime(a1) ^ a1 ^ a2 ^ a3;
          state[i + 1] = a0 ^ xtime(a1) ^ xtime(a2) ^ a2 ^ a3;
          state[i + 2] = a0 ^ a1 ^ xtime(a2) ^ xtime(a3) ^ a3;
          state[i + 3] = xtime(a0) ^ a0 ^ a1 ^ a2 ^ xtime(a3);
        }
      }
      addRound(round);
    }
  } else {
    addRound(10);
    for (let round = 9; round >= 0; round--) {
      const t = state.slice();
      state[1] = t[13]; state[5] = t[1]; state[9] = t[5]; state[13] = t[9];
      state[2] = t[10]; state[6] = t[14]; state[10] = t[2]; state[14] = t[6];
      state[3] = t[7]; state[7] = t[11]; state[11] = t[15]; state[15] = t[3];
      for (let i = 0; i < 16; i++) state[i] = INV_SBOX[state[i]];
      addRound(round);
      if (round > 0) {
        for (let c = 0; c < 4; c++) {
          const i = c * 4;
          const a0 = state[i], a1 = state[i + 1], a2 = state[i + 2], a3 = state[i + 3];
          state[i] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
          state[i + 1] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
          state[i + 2] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
          state[i + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
        }
      }
    }
  }
  return state;
}

function decryptKey(data: Uint8Array, key: Uint8Array): Uint8Array {
  const roundKeys = expandKey(key);
  const out = new Uint8Array(data.length);
  for (let offset = 0; offset < data.length; offset += 16) {
    out.set(aesBlock(data.subarray(offset, offset + 16), roundKeys, false), offset);
  }
  return out;
}

function encryptKey(data: Uint8Array, key: Uint8Array): Uint8Array {
  const roundKeys = expandKey(key);
  const out = new Uint8Array(data.length);
  for (let offset = 0; offset < data.length; offset += 16) {
    out.set(aesBlock(data.subarray(offset, offset + 16), roundKeys, true), offset);
  }
  return out;
}

function cbcDecrypt(data: Uint8Array, key: Uint8Array): Uint8Array {
  const roundKeys = expandKey(key);
  const out = new Uint8Array(data.length);
  let iv = new Uint8Array(16);
  for (let offset = 0; offset < data.length; offset += 16) {
    const block = data.subarray(offset, offset + 16);
    const plain = aesBlock(block, roundKeys, false);
    for (let i = 0; i < 16; i++) out[offset + i] = plain[i] ^ iv[i];
    iv = new Uint8Array(block);
  }
  return out;
}

function cbcEncrypt(data: Uint8Array, key: Uint8Array): Uint8Array {
  const roundKeys = expandKey(key);
  const out = new Uint8Array(data.length);
  let iv = new Uint8Array(16);
  for (let offset = 0; offset < data.length; offset += 16) {
    const block = new Uint8Array(16);
    for (let i = 0; i < 16; i++) block[i] = data[offset + i] ^ iv[i];
    const enc = aesBlock(block, roundKeys, true);
    out.set(enc, offset);
    iv = new Uint8Array(enc);
  }
  return out;
}

function wordsFromBytes(bytes: Uint8Array): number[] {
  const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
  padded.set(bytes);
  const words: number[] = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push(((padded[i] << 24) | (padded[i + 1] << 16) | (padded[i + 2] << 8) | padded[i + 3]) >>> 0);
  }
  return words;
}

function bytesFromWords(words: number[]): Uint8Array {
  const out = new Uint8Array(words.length * 4);
  words.forEach((word, index) => {
    out[index * 4] = word >>> 24;
    out[index * 4 + 1] = (word >>> 16) & 0xff;
    out[index * 4 + 2] = (word >>> 8) & 0xff;
    out[index * 4 + 3] = word & 0xff;
  });
  return out;
}

function prepareKeyV1(password: string): Uint8Array {
  const words = wordsFromBytes(new TextEncoder().encode(password));
  let pkey = [0x93c467e3, 0x7db0c7a4, 0xd1be3f81, 0x0152cb56];
  for (let round = 0; round < 0x10000; round++) {
    for (let offset = 0; offset < Math.max(words.length, 1); offset += 4) {
      const keyWords = [0, 0, 0, 0];
      for (let i = 0; i < 4; i++) if (offset + i < words.length) keyWords[i] = words[offset + i];
      pkey = Array.from(wordsFromBytes(encryptKey(bytesFromWords(pkey), bytesFromWords(keyWords))));
      if (words.length === 0) break;
    }
  }
  return bytesFromWords(pkey);
}

function stringhash(email: string, key: Uint8Array): string {
  const words = wordsFromBytes(new TextEncoder().encode(email));
  const hash = [0, 0, 0, 0];
  words.forEach((word, index) => { hash[index % 4] ^= word; });
  let block = bytesFromWords(hash);
  for (let i = 0; i < 0x4000; i++) block = cbcEncrypt(block, key);
  const hashed = wordsFromBytes(block);
  return b64encode(bytesFromWords([hashed[0], hashed[2]]));
}

function megaError(code: number): string {
  if (code === -9) return 'MEGA rejected the email or password.';
  if (code === -15) return 'MEGA rejected the session.';
  if (code === -16) return 'MEGA has blocked this account.';
  if (code === -26) return 'MEGA needs the 6-digit authenticator code.';
  return `MEGA returned error ${code}.`;
}

async function solveHashcash(header: string): Promise<string> {
  const parts = header.split(':');
  if (parts.length !== 4 || parts[0] !== '1' || parts[3].length !== 64) {
    throw new Error('MEGA sent a hashcash challenge that could not be read.');
  }
  const easiness = Number(parts[1]);
  const base = ((easiness & 63) << 1) + 1;
  const shifts = (easiness >> 6) * 7 + 3;
  const threshold = base << shifts;
  const token = b64decode(parts[3]);
  const buffer = new Uint8Array(4 + HASHCASH_REPEATS * HASHCASH_SLOT);
  for (let i = 0; i < HASHCASH_REPEATS; i++) buffer.set(token, 4 + i * HASHCASH_SLOT);
  for (;;) {
    for (let j = 0; j < 4; j++) {
      buffer[j] = (buffer[j] + 1) & 0xff;
      if (buffer[j] !== 0) break;
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(buffer)));
    const value = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
    if (value <= threshold) return `1:${parts[3]}:${b64encode(buffer.subarray(0, 4))}`;
  }
}

async function api(endpoint: string, sid: string | null, payload: unknown): Promise<unknown> {
  let url = `${endpoint}?id=${Math.floor(Math.random() * 0xffffffff)}`;
  if (sid) url += `&sid=${encodeURIComponent(sid)}`;
  let hashcash: string | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (hashcash) headers['X-Hashcash'] = hashcash;
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    if (response.status === 402) {
      const challenge = response.headers.get('X-Hashcash');
      if (!challenge) throw new Error('MEGA asked for hashcash but sent no challenge.');
      hashcash = await solveHashcash(challenge);
      continue;
    }
    if (!response.ok) throw new Error(`MEGA returned HTTP ${response.status}.`);
    const body = await response.json() as unknown;
    const code = typeof body === 'number' ? body : Array.isArray(body) && typeof body[0] === 'number' ? body[0] : null;
    if (typeof code === 'number' && code < 0) throw new Error(megaError(code));
    return Array.isArray(body) ? body[0] : body;
  }
  throw new Error('MEGA kept asking for hashcash.');
}

function readMpi(data: Uint8Array, offset: { value: number }): bigint {
  const bits = (data[offset.value] << 8) | data[offset.value + 1];
  const len = Math.ceil(bits / 8);
  offset.value += 2;
  let value = 0n;
  for (let i = 0; i < len; i++) value = (value << 8n) | BigInt(data[offset.value + i]);
  offset.value += len;
  return value;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function bytesFromBigint(value: bigint): Uint8Array {
  let hex = value.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function derivePassword(email: string, password: string, saltInfo: { v?: number; s?: string }): Promise<{ key: Uint8Array; uh: string }> {
  if ((saltInfo.v || 1) >= 2) {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({
      name: 'PBKDF2',
      salt: new Uint8Array(b64decode(saltInfo.s || '')),
      iterations: 100000,
      hash: 'SHA-512',
    }, material, 256));
    return { key: bits.subarray(0, 16), uh: b64encode(bits.subarray(16)) };
  }
  const key = prepareKeyV1(password);
  return { key, uh: stringhash(email, key) };
}

interface MegaSession {
  sid: string;
  masterKey: Uint8Array;
  email: string;
  endpoint: string;
}

function megaEndpoint(endpoint?: string): string {
  const raw = (endpoint || defaultEndpoint('MEGA Drive')).trim().replace(/\/+$/, '');
  const withPath = raw.endsWith('/cs') ? raw : `${raw}/cs`;
  let host = '';
  try {
    const parsed = new URL(withPath);
    host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:') throw new Error('https');
  } catch {
    throw new Error('MEGA requests must go to mega.co.nz over HTTPS.');
  }
  const megaHost = host === 'mega.co.nz' || host.endsWith('.mega.co.nz') || host === 'mega.nz' || host.endsWith('.mega.nz');
  if (!megaHost) throw new Error('MEGA requests must go to mega.co.nz over HTTPS.');
  return withPath;
}

async function login(emailInput: string, passwordInput: string, mfa: string | undefined, endpointInput?: string): Promise<MegaSession> {
  const email = emailInput.trim().toLowerCase();
  const password = passwordInput.trim();
  if (!email.includes('@')) throw new Error('MEGA sign-in needs the account email.');
  if (!password) throw new Error('Enter the MEGA password first.');
  const endpoint = megaEndpoint(endpointInput);
  const saltInfo = await api(endpoint, null, [{ a: 'us0', user: email }]) as { v?: number; s?: string };
  const derived = await derivePassword(email, password, saltInfo);
  const loginReq: Record<string, string> = { a: 'us', user: email, uh: derived.uh };
  if (mfa?.trim()) loginReq.mfa = mfa.trim();
  const result = await api(endpoint, null, [loginReq]) as { k?: string; csid?: string; privk?: string; tsid?: string };
  const masterKey = decryptKey(b64decode(result.k || ''), derived.key).subarray(0, 16);
  let sid = '';
  if (result.tsid) {
    const raw = b64decode(result.tsid);
    const check = encryptKey(raw.subarray(0, 16), masterKey);
    if (check.some((byte, index) => byte !== raw[raw.length - 16 + index])) {
      throw new Error('MEGA rejected the email or password.');
    }
    sid = result.tsid;
  } else {
    const privateKey = decryptKey(b64decode(result.privk || ''), masterKey);
    const offset = { value: 0 };
    const p = readMpi(privateKey, offset);
    const q = readMpi(privateKey, offset);
    const d = readMpi(privateKey, offset);
    const csid = b64decode(result.csid || '');
    let encrypted = 0n;
    for (const byte of csid.subarray(2)) encrypted = (encrypted << 8n) | BigInt(byte);
    const plain = bytesFromBigint(modPow(encrypted, d, p * q));
    if (plain.length < 43) throw new Error('MEGA sign-in did not return a usable session.');
    sid = b64encode(plain.subarray(0, 43));
  }
  return { sid, masterKey, email, endpoint };
}

function nodeKey(node: { k?: string; u?: string }, masterKey: Uint8Array): Uint8Array | null {
  if (!node.k) return null;
  for (const part of node.k.split('/')) {
    const split = part.indexOf(':');
    if (split < 0) continue;
    const handle = part.slice(0, split);
    if (handle === node.u || node.k.split(':').length === 2) {
      return decryptKey(b64decode(part.slice(split + 1)), masterKey);
    }
  }
  return null;
}

function decryptName(node: { t?: number; a?: string; k?: string; u?: string }, masterKey: Uint8Array): string | null {
  if (node.t === 2) return 'Cloud Drive';
  if (node.t === 3) return 'Inbox';
  if (node.t === 4) return 'Rubbish Bin';
  const key = nodeKey(node, masterKey);
  if (!key || !node.a) return null;
  let attrKey = key.subarray(0, 16);
  if (node.t === 0) {
    if (key.length < 32) return null;
    attrKey = new Uint8Array(16);
    for (let i = 0; i < 16; i++) attrKey[i] = key[i] ^ key[i + 16];
  }
  const plain = cbcDecrypt(b64decode(node.a), attrKey);
  const text = new TextDecoder().decode(plain).replace(/\0+$/g, '');
  if (!text.startsWith('MEGA')) return null;
  try {
    const parsed = JSON.parse(text.slice(4)) as { n?: string };
    return parsed.n || null;
  } catch {
    return null;
  }
}

async function accountInfo(session: MegaSession): Promise<ProviderAccountInfo> {
  const user = await api(session.endpoint, session.sid, [{ a: 'ug' }]) as { email?: string; name?: string };
  const quota = await api(session.endpoint, session.sid, [{ a: 'uq', xfer: 1, strg: 1 }]) as { cstrg?: number; mstrg?: number };
  return {
    email: user.email || session.email,
    displayName: user.name,
    usedBytes: quota.cstrg || 0,
    totalBytes: quota.mstrg || 0,
  };
}

const browserSessions = new Map<string, MegaSession>();

async function listBrowser(session: MegaSession): Promise<ProviderSyncResult> {
  const account = await accountInfo(session);
  const listing = await api(session.endpoint, session.sid, [{ a: 'f', c: 1, r: 1 }]) as {
    f?: Array<{ h?: string; p?: string; t?: number; a?: string; k?: string; u?: string; s?: number; ts?: number }>;
  };
  const nodes = listing.f || [];
  const names = new Map<string, string>();
  const parents = new Map<string, string>();
  const types = new Map<string, number>();
  for (const node of nodes) {
    if (!node.h) continue;
    types.set(node.h, node.t || 0);
    if (node.p) parents.set(node.h, node.p);
    const name = decryptName(node, session.masterKey);
    if (name) names.set(node.h, name);
  }
    const files: RemoteEntry[] = [];
  for (const node of nodes) {
    if ((node.t !== 0 && node.t !== 1) || !node.h) continue;
    let current = node.h;
    let inTrash = false;
    const pathParts: string[] = [];
    for (let depth = 0; depth < 32; depth++) {
      if (types.get(current) === 4) { inTrash = true; break; }
      const name = names.get(current);
      if (name) pathParts.push(name);
      const parent = parents.get(current);
      if (!parent) break;
      current = parent;
    }
    if (inTrash) continue;
    const name = names.get(node.h);
    if (!name) continue;
    pathParts.reverse();
    files.push({
      id: node.h,
      remoteId: node.h,
      name,
      path: `/${pathParts.join('/')}`,
      isFolder: node.t === 1,
      sizeBytes: node.s || 0,
      mimeType: node.t === 1 ? 'inode/directory' : 'application/octet-stream',
      updatedAt: node.ts ? String(node.ts) : '',
    });
    if (files.length >= 500) break;
  }
  return { account, entries: files };
}

export interface MegaSignInInput {
  email: string;
  password?: string;
  mfa?: string;
  endpoint?: string;
  hasSecret?: boolean;
}

/** Sign in to MEGA and list the account. Desktop keeps the session in the keychain; the browser preview keeps it in memory. */
export async function syncMega(input: MegaSignInInput): Promise<ProviderSyncResult> {
  const accountId = accountIdForProvider('MEGA Drive');
  if (isTauri()) {
    if (input.password?.trim()) {
      return invoke<ProviderSyncResult>('mega_sign_in', {
        email: input.email,
        password: input.password,
        mfa: input.mfa || null,
        endpoint: input.endpoint || null,
      });
    }
    if (!input.hasSecret) throw new Error('Enter the MEGA password first.');
    return invoke<ProviderSyncResult>('mega_resume');
  }

  if (input.password?.trim()) {
    const session = await login(input.email, input.password, input.mfa, input.endpoint);
    const result = await listBrowser(session);
    browserSessions.set(accountId, session);
    return result;
  }
  const session = browserSessions.get(accountId);
  if (!session) {
    throw new Error(input.hasSecret ? 'Sign in to MEGA again.' : 'Enter the MEGA password first.');
  }
  return listBrowser(session);
}

/** Check a MEGA sign-in. A saved desktop session can be checked without typing the password again. */
export async function testMega(input: MegaSignInInput): Promise<ProviderAccountInfo> {
  if (isTauri()) {
    if (input.password?.trim()) {
      return invoke<ProviderAccountInfo>('mega_test', {
        email: input.email,
        password: input.password,
        mfa: input.mfa || null,
        endpoint: input.endpoint || null,
      });
    }
    if (!input.hasSecret) throw new Error('Enter the MEGA password first.');
    return invoke<ProviderAccountInfo>('mega_resume_test');
  }
  if (input.password?.trim()) {
    const session = await login(input.email, input.password, input.mfa, input.endpoint);
    return accountInfo(session);
  }
  const session = browserSessions.get(accountIdForProvider('MEGA Drive'));
  if (!session) {
    throw new Error(input.hasSecret ? 'Sign in to MEGA again.' : 'Enter the MEGA password first.');
  }
  return accountInfo(session);
}

export function clearMegaBrowserSession(): void {
  browserSessions.delete(accountIdForProvider('MEGA Drive'));
}

export function megaCredentials(input: MegaSignInInput): ProviderCredentials {
  return {
    accountId: accountIdForProvider('MEGA Drive'),
    provider: 'MEGA Drive',
    authKind: 'password',
    username: input.email.trim().toLowerCase(),
    hasSecret: true,
    endpoint: defaultEndpoint('MEGA Drive'),
    updatedAt: new Date().toISOString(),
  };
}
