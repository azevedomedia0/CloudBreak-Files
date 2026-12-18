/**
 * Cloud adapter tests against mocked HTTP. No network and no provider credentials are used, so this proves
 * the request shapes and control flow, not that a real provider accepts them.
 * Run: npx tsx scripts/cloud-adapters-test.mts
 */

import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() { return store.size; },
} as Storage;

const http = await import('../src/services/cloud/http.ts');
const transfer = await import('../src/services/cloud/transfer.ts');
const types = await import('../src/services/cloud/types.ts');
const { googleDriveAdapter, buildDrivePaths } = await import('../src/services/cloud/adapters/googleDrive.ts');
const { dropboxAdapter, dropboxArg } = await import('../src/services/cloud/adapters/dropbox.ts');
const { oneDriveAdapter, syncOneDrive } = await import('../src/services/cloud/adapters/oneDrive.ts');
const { nextcloudAdapter, parsePropfind, encodeDavPath } = await import('../src/services/cloud/adapters/nextcloud.ts');
const { mapRemoteEntries } = await import('../src/services/cloud/mapRemote.ts');
const { transferStore } = await import('../src/services/cloud/transfers.ts');
const vault = await import('../src/utils/cloudVault.ts');

type Req = import('../src/services/cloud/types.ts').CloudHttpRequest;
type Res = import('../src/services/cloud/types.ts').CloudHttpResponse;
type Creds = import('../src/services/cloud/types.ts').ProviderCredentials;

const ok = (body: unknown, status = 200, headers: Record<string, string> = {}): Res => ({
  status,
  body: typeof body === 'string' ? body : JSON.stringify(body),
  headers,
});

interface Sent { req: Req; bytes?: Uint8Array }
let sent: Sent[] = [];
let handler: (req: Req, bytes?: Uint8Array) => Res | Promise<Res> = () => ok({});

http.setCloudTransport(async req => {
  sent.push({ req });
  return handler(req);
});
transfer.setTransferTransports({
  chunk: async (req, bytes) => {
    sent.push({ req, bytes });
    return handler(req, bytes);
  },
});

function reset(next: typeof handler): void {
  sent = [];
  handler = next;
}

const savedCreds = (provider: Creds['provider'], extra: Partial<Creds> = {}): Creds => ({
  accountId: 'gdrive',
  provider,
  authKind: 'oauth',
  hasSecret: true,
  updatedAt: 'now',
  ...extra,
});

function fakeSource(size: number, name = 'big.bin') {
  return {
    name,
    size,
    mimeType: 'application/octet-stream',
    async read(offset: number, length: number) {
      assert.ok(offset + length <= size, 'read past the end');
      return new Uint8Array(length).fill(offset % 251);
    },
  };
}

const ctx = () => ({ transferId: 't1', onProgress: undefined as undefined | ((d: number, t: number) => void) });
const CHUNK = transfer.UPLOAD_CHUNK_BYTES;

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// Auth and transport
// ---------------------------------------------------------------------------------------------

await test('saved accounts send only their id; typed secrets travel as headers', () => {
  const saved = http.withAuth(savedCreds('Google Drive'), { method: 'GET', url: 'https://x' });
  assert.equal(saved.accountId, 'gdrive');
  assert.equal(saved.headers?.Authorization, undefined);

  const pasted = http.withAuth(savedCreds('Dropbox', { accessToken: ' tok ' }), { method: 'GET', url: 'https://x' });
  assert.equal(pasted.headers?.Authorization, 'Bearer tok');
  assert.equal(pasted.accountId, undefined);

  const nc = http.withAuth(savedCreds('Nextcloud', { username: 'ann', password: 'pw' }), { method: 'GET', url: 'https://x' });
  assert.equal(nc.headers?.Authorization, `Basic ${btoa('ann:pw')}`);
});

await test('a 401 becomes NeedsReconnectError and Rust reconnect errors are mapped', async () => {
  reset(() => ok('nope', 401));
  await assert.rejects(() => http.cloudJson({ method: 'GET', url: 'https://x' }), types.NeedsReconnectError);
  const mapped = http.mapTransportError('NEEDS_RECONNECT: Google Drive sign-in expired or was revoked. Reconnect the account.');
  assert.ok(types.isNeedsReconnect(mapped));
  assert.match(mapped.message, /Google Drive sign-in expired/);
  assert.ok(!types.isNeedsReconnect(http.mapTransportError('Request failed: timeout')));
});

// ---------------------------------------------------------------------------------------------
// Chunked upload helper
// ---------------------------------------------------------------------------------------------

await test('uploadInChunks sends aligned chunks, reports progress and retries a 503', async () => {
  const size = CHUNK * 2 + 10;
  const progress: Array<[number, number]> = [];
  const ranges: string[] = [];
  let failed = false;
  const res = await transfer.uploadInChunks(
    fakeSource(size),
    { transferId: 't', onProgress: (d, t) => progress.push([d, t]) },
    CHUNK,
    async (bytes, from, to) => {
      if (from === CHUNK && !failed) {
        failed = true;
        return ok('busy', 503);
      }
      ranges.push(`${from}-${to}:${bytes.length}`);
      return ok({}, to === size ? 200 : 308);
    },
    { retryDelayMs: 1 },
  );
  assert.equal(res?.status, 200);
  assert.deepEqual(ranges, [`0-${CHUNK}:${CHUNK}`, `${CHUNK}-${CHUNK * 2}:${CHUNK}`, `${CHUNK * 2}-${size}:10`]);
  assert.deepEqual(progress.at(0), [0, size]);
  assert.deepEqual(progress.at(-1), [size, size]);
  assert.ok(CHUNK % (256 * 1024) === 0 && CHUNK % (320 * 1024) === 0);
});

await test('uploadInChunks stops on cancel, on a rejected chunk, and after repeated failures', async () => {
  const controller = new AbortController();
  await assert.rejects(
    () => transfer.uploadInChunks(fakeSource(CHUNK * 3), { transferId: 't', signal: controller.signal }, CHUNK, async () => {
      controller.abort();
      return ok({}, 308);
    }),
    types.TransferCancelledError,
  );
  await assert.rejects(
    () => transfer.uploadInChunks(fakeSource(CHUNK), { transferId: 't' }, CHUNK, async () => ok('denied', 403), { accept: s => s < 400 }),
    /rejected the upload \(403\)/,
  );
  let calls = 0;
  await assert.rejects(
    () => transfer.uploadInChunks(fakeSource(10), { transferId: 't' }, CHUNK, async () => { calls += 1; throw new Error('socket closed'); }, { retries: 2, retryDelayMs: 1 }),
    /socket closed/,
  );
  assert.equal(calls, 3);
  await assert.rejects(
    () => transfer.uploadInChunks(fakeSource(10), { transferId: 't' }, CHUNK, async () => { throw new types.NeedsReconnectError(); }),
    types.NeedsReconnectError,
  );
});

// ---------------------------------------------------------------------------------------------
// Google Drive
// ---------------------------------------------------------------------------------------------

await test('Google Drive: folder, rename and trash requests', async () => {
  const creds = savedCreds('Google Drive');
  reset(req => ok({ id: 'f1', name: 'Docs', mimeType: 'application/vnd.google-apps.folder' }, req.method === 'POST' ? 200 : 200));
  const folder = await googleDriveAdapter.createFolder(creds, { remoteId: 'root1', path: '/A' }, 'Docs');
  assert.equal(folder.isFolder, true);
  assert.equal(folder.path, '/A/Docs');
  const created = JSON.parse(sent[0].req.body!);
  assert.deepEqual(created.parents, ['root1']);
  assert.equal(created.mimeType, 'application/vnd.google-apps.folder');
  assert.equal(sent[0].req.accountId, 'gdrive');

  reset(() => ok({ id: 'f1', name: 'New', mimeType: 'text/plain' }));
  const renamed = await googleDriveAdapter.rename(creds, { remoteId: 'f1', path: '/A/Old', isFolder: false }, 'New');
  assert.equal(renamed.path, '/A/New');
  assert.equal(sent[0].req.method, 'PATCH');
  assert.deepEqual(JSON.parse(sent[0].req.body!), { name: 'New' });

  reset(() => ok({ id: 'f1' }));
  await googleDriveAdapter.remove(creds, { remoteId: 'f1', path: '/A/New', isFolder: false });
  assert.deepEqual(JSON.parse(sent[0].req.body!), { trashed: true });
  assert.equal(sent[0].req.method, 'PATCH');
});

await test('Google Drive: resumable upload in several chunks', async () => {
  const size = CHUNK + 5;
  reset((req, bytes) => {
    if (req.url.includes('uploadType=resumable')) return ok('', 200, { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=abc' });
    const range = req.headers!['Content-Range'];
    if (range.endsWith(`-${size - 1}/${size}`)) return ok({ id: 'new1', name: 'big.bin', mimeType: 'application/octet-stream', size: String(size) });
    return ok('', 308);
  });
  const progress: number[] = [];
  const entry = await googleDriveAdapter.upload(savedCreds('Google Drive'), { remoteId: 'p1', path: '/P' }, fakeSource(size), {
    transferId: 't', onProgress: done => progress.push(done),
  });
  const [start, c1, c2] = sent;
  assert.match(start.req.url, /^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?uploadType=resumable/);
  assert.equal(start.req.headers!['X-Upload-Content-Length'], String(size));
  assert.deepEqual(JSON.parse(start.req.body!), { name: 'big.bin', parents: ['p1'] });
  assert.equal(c1.req.headers!['Content-Range'], `bytes 0-${CHUNK - 1}/${size}`);
  assert.equal(c2.req.headers!['Content-Range'], `bytes ${CHUNK}-${size - 1}/${size}`);
  assert.equal(c1.bytes!.length, CHUNK);
  assert.equal(c2.bytes!.length, 5);
  assert.equal(entry.remoteId, 'new1');
  assert.equal(entry.path, '/P/big.bin');
  assert.deepEqual(progress, [0, CHUNK, size]);
});

await test('Google Drive: empty file and refused session', async () => {
  reset(req => req.url.includes('resumable')
    ? ok('', 200, { location: 'https://www.googleapis.com/upload/x?upload_id=1' })
    : ok({ id: 'e1', name: 'empty.txt', mimeType: 'text/plain' }));
  const entry = await googleDriveAdapter.upload(savedCreds('Google Drive'), null, fakeSource(0, 'empty.txt'), ctx());
  assert.equal(sent[1].req.headers!['Content-Range'], 'bytes */0');
  assert.equal(entry.path, '/empty.txt');

  reset(() => ok('quota', 403));
  await assert.rejects(() => googleDriveAdapter.upload(savedCreds('Google Drive'), null, fakeSource(5), ctx()), /refused the upload \(403\)/);
});

await test('Google Drive: downloads, exports Google documents and refuses shortcuts', async () => {
  let request: Req | undefined;
  transfer.setTransferTransports({
    download: async req => {
      request = req;
      return { status: 200, path: '/tmp/x/file', sizeBytes: 3, headers: {}, errorBody: '' };
    },
  });
  const creds = savedCreds('Google Drive');
  await googleDriveAdapter.download(creds, { remoteId: 'abc', path: '/a.png', name: 'a.png', mimeType: 'image/png' }, ctx());
  assert.match(request!.url, /\/files\/abc\?alt=media/);
  assert.equal(request!.accountId, 'gdrive');

  const doc = await googleDriveAdapter.download(creds, { remoteId: 'doc1', path: '/Notes', name: 'Notes', mimeType: 'application/vnd.google-apps.document' }, ctx());
  assert.match(request!.url, /\/files\/doc1\/export\?mimeType=application%2Fvnd\.openxmlformats-officedocument\.wordprocessingml\.document/);
  assert.equal(doc.fileName, 'Notes.docx');

  await assert.rejects(
    () => googleDriveAdapter.download(creds, { remoteId: 's', path: '/s', name: 's', mimeType: 'application/vnd.google-apps.shortcut' }, ctx()),
    /no file to download/,
  );

  transfer.setTransferTransports({ download: async () => ({ status: 404, path: null, sizeBytes: 0, headers: {}, errorBody: '{"error":"gone"}' }) });
  await assert.rejects(() => googleDriveAdapter.download(creds, { remoteId: 'x', path: '/x', name: 'x', mimeType: 'text/plain' }, ctx()), /Download failed \(404\)/);
  transfer.setTransferTransports({ download: null });
});

await test('Google Drive: parent chains become folder paths even when a child is listed first', () => {
  const entries = buildDrivePaths([
    { id: 'c', name: 'c.txt', mimeType: 'text/plain', parents: ['b'] },
    { id: 'b', name: 'B', mimeType: 'application/vnd.google-apps.folder', parents: ['a'] },
    { id: 'a', name: 'A', mimeType: 'application/vnd.google-apps.folder', parents: ['rootless'] },
    { id: 'loop1', name: 'L1', mimeType: 'application/vnd.google-apps.folder', parents: ['loop2'] },
    { id: 'loop2', name: 'L2', mimeType: 'application/vnd.google-apps.folder', parents: ['loop1'] },
  ]);
  const byName = Object.fromEntries(entries.map(e => [e.name, e.path]));
  assert.equal(byName['c.txt'], '/A/B/c.txt');
  assert.equal(byName.B, '/A/B');
  assert.equal(byName.A, '/A');
  assert.ok(byName.L1.startsWith('/') && byName.L2.startsWith('/'));

  const library = mapRemoteEntries('gdrive', entries);
  const b = library.folders.find(f => f.name === 'B')!;
  assert.equal(b.remote?.remoteId, 'b');
  assert.equal(library.files[0].folderId, b.id);
  assert.equal(library.files[0].remote?.remoteId, 'c');
});

// ---------------------------------------------------------------------------------------------
// Dropbox
// ---------------------------------------------------------------------------------------------

await test('Dropbox: header arguments escape non-ASCII characters', () => {
  const arg = dropboxArg({ path: '/Café/日本.txt' });
  assert.ok(/^[\x20-\x7e]*$/.test(arg));
  assert.deepEqual(JSON.parse(arg), { path: '/Café/日本.txt' });
});

await test('Dropbox: folder, rename and delete use the v2 routes', async () => {
  const creds = savedCreds('Dropbox', { accountId: 'dropbox' });
  reset(() => ok({ metadata: { '.tag': 'folder', id: 'id:f1', name: 'New', path_display: '/Pics/New' } }));
  const folder = await dropboxAdapter.createFolder(creds, { remoteId: 'id:p', path: '/Pics' }, 'New');
  assert.match(sent[0].req.url, /\/files\/create_folder_v2$/);
  assert.deepEqual(JSON.parse(sent[0].req.body!), { path: '/Pics/New', autorename: false });
  assert.equal(folder.remoteId, 'id:f1');

  reset(() => ok({ metadata: { '.tag': 'file', id: 'id:x', name: 'b.txt', path_display: '/Pics/b.txt' } }));
  await dropboxAdapter.rename(creds, { remoteId: 'id:x', path: '/Pics/a.txt', isFolder: false }, 'b.txt');
  assert.deepEqual(JSON.parse(sent[0].req.body!), { from_path: 'id:x', to_path: '/Pics/b.txt', autorename: false });

  reset(() => ok({ metadata: {} }));
  await dropboxAdapter.remove(creds, { remoteId: 'id:x', path: '/Pics/b.txt', isFolder: false });
  assert.match(sent[0].req.url, /\/files\/delete_v2$/);
  assert.deepEqual(JSON.parse(sent[0].req.body!), { path: 'id:x' });
});

await test('Dropbox: small files use one request, large files use an upload session', async () => {
  const creds = savedCreds('Dropbox', { accountId: 'dropbox' });
  reset(() => ok({ '.tag': 'file', id: 'id:n', name: 'small.bin', path_display: '/small.bin', size: 100 }));
  await dropboxAdapter.upload(creds, null, fakeSource(100, 'small.bin'), ctx());
  assert.equal(sent.length, 1);
  assert.match(sent[0].req.url, /content\.dropboxapi\.com\/2\/files\/upload$/);
  assert.deepEqual(JSON.parse(sent[0].req.headers!['Dropbox-API-Arg']), { path: '/small.bin', mode: 'add', autorename: true, mute: false });

  const size = CHUNK * 2 + 1;
  reset(req => {
    if (req.url.endsWith('upload_session/start')) return ok({ session_id: 'S1' });
    if (req.url.endsWith('upload_session/append_v2')) return ok('null');
    return ok({ '.tag': 'file', id: 'id:big', name: 'big.bin', path_display: '/big.bin', size });
  });
  const entry = await dropboxAdapter.upload(creds, null, fakeSource(size), ctx());
  assert.deepEqual(sent.map(s => s.req.url.split('/').pop()), ['start', 'append_v2', 'finish']);
  assert.deepEqual(JSON.parse(sent[1].req.headers!['Dropbox-API-Arg']).cursor, { session_id: 'S1', offset: CHUNK });
  const finish = JSON.parse(sent[2].req.headers!['Dropbox-API-Arg']);
  assert.deepEqual(finish.cursor, { session_id: 'S1', offset: CHUNK * 2 });
  assert.equal(finish.commit.path, '/big.bin');
  assert.equal(sent[2].bytes!.length, 1);
  assert.equal(entry.remoteId, 'id:big');
});

await test('Dropbox: download posts the file id in the API argument header', async () => {
  let request: Req | undefined;
  transfer.setTransferTransports({ download: async req => { request = req; return { status: 200, path: '/tmp/d/x', sizeBytes: 1, headers: {}, errorBody: '' }; } });
  await dropboxAdapter.download(savedCreds('Dropbox', { accountId: 'dropbox' }), { remoteId: 'id:zz', path: '/Café.txt', name: 'Café.txt' }, ctx());
  assert.equal(request!.method, 'POST');
  assert.deepEqual(JSON.parse(request!.headers!['Dropbox-API-Arg']), { path: 'id:zz' });
  transfer.setTransferTransports({ download: null });
});

// ---------------------------------------------------------------------------------------------
// OneDrive
// ---------------------------------------------------------------------------------------------

await test('OneDrive: createFolder, rename and delete', async () => {
  const creds = savedCreds('OneDrive', { accountId: 's3' });
  reset(() => ok({ id: 'n1', name: 'Trip', folder: {} }, 201));
  const folder = await oneDriveAdapter.createFolder(creds, { remoteId: 'p1', path: '/Photos' }, 'Trip');
  assert.match(sent[0].req.url, /\/me\/drive\/items\/p1\/children$/);
  assert.equal(folder.path, '/Photos/Trip');

  reset(() => ok({ id: 'n1', name: 'Trip 2', folder: {} }));
  await oneDriveAdapter.rename(creds, { remoteId: 'n1', path: '/Photos/Trip', isFolder: true }, 'Trip 2');
  assert.equal(sent[0].req.method, 'PATCH');

  reset(() => ok('', 204));
  await oneDriveAdapter.remove(creds, { remoteId: 'n1', path: '/Photos/Trip 2', isFolder: true });
  assert.equal(sent[0].req.method, 'DELETE');
  reset(() => ok('{"error":"locked"}', 423));
  await assert.rejects(() => oneDriveAdapter.remove(creds, { remoteId: 'n1', path: '/x', isFolder: false }), /could not delete/);
});

await test('OneDrive: upload session chunks go to the pre-authenticated URL without the account token', async () => {
  const size = CHUNK + 1;
  reset(req => {
    if (req.url.endsWith('createUploadSession')) return ok({ uploadUrl: 'https://contoso.sharepoint.com/_api/upload/xyz' });
    if (req.headers!['Content-Range'].startsWith('bytes 0-')) return ok({ nextExpectedRanges: [] }, 202);
    return ok({ id: 'item9', name: 'My File.bin', size, file: { mimeType: 'application/octet-stream' } }, 201);
  });
  const entry = await oneDriveAdapter.upload(savedCreds('OneDrive', { accountId: 's3' }), null, fakeSource(size, 'My File.bin'), ctx());
  assert.match(sent[0].req.url, /\/me\/drive\/root:\/My%20File\.bin:\/createUploadSession$/);
  assert.equal(sent[0].req.accountId, 's3');
  for (const chunk of sent.slice(1)) {
    assert.equal(chunk.req.url, 'https://contoso.sharepoint.com/_api/upload/xyz');
    assert.equal(chunk.req.accountId, undefined);
    assert.equal(chunk.req.headers!.Authorization, undefined);
  }
  assert.equal(sent[1].req.headers!['Content-Range'], `bytes 0-${CHUNK - 1}/${size}`);
  assert.equal(sent[2].req.headers!['Content-Range'], `bytes ${CHUNK}-${size - 1}/${size}`);
  assert.equal(entry.remoteId, 'item9');

  reset(() => ok({ id: 'z', name: 'e.txt', file: {} }, 201));
  await oneDriveAdapter.upload(savedCreds('OneDrive', { accountId: 's3' }), { remoteId: 'p', path: '/P' }, fakeSource(0, 'e.txt'), ctx());
  assert.match(sent[0].req.url, /\/items\/p:\/e\.txt:\/content$/);
});

await test('OneDrive: sync walks into sub folders', async () => {
  reset(req => {
    if (req.url.endsWith('/me/drive')) return ok({ owner: { user: { email: 'a@b.c' } }, quota: { used: 1, total: 2 } });
    if (req.url.includes('/root/children')) return ok({ value: [{ id: 'd1', name: 'Docs', folder: {} }, { id: 'f0', name: 'top.txt', file: { mimeType: 'text/plain' } }] });
    if (req.url.includes('/items/d1/children')) return ok({ value: [{ id: 'f1', name: 'deep.txt', file: { mimeType: 'text/plain' } }] });
    return ok({}, 404);
  });
  const result = await syncOneDrive(savedCreds('OneDrive', { accountId: 's3' }));
  assert.deepEqual(result.entries.map(e => e.path).sort(), ['/Docs', '/Docs/deep.txt', '/top.txt']);
});

// ---------------------------------------------------------------------------------------------
// Nextcloud (WebDAV)
// ---------------------------------------------------------------------------------------------

const NC = 'https://cloud.example.org/remote.php/dav/files/ann';
const nextcloudCreds = savedCreds('Nextcloud', { accountId: 'nextcloud', username: 'ann', endpoint: NC, authKind: 'password' });

await test('Nextcloud: PROPFIND parsing yields paths relative to the endpoint', () => {
  const xml = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
  <d:response><d:href>/remote.php/dav/files/ann/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
  <d:response><d:href>/remote.php/dav/files/ann/My%20Docs/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getlastmodified>Tue, 02 Jan 2024 10:00:00 GMT</d:getlastmodified></d:prop></d:propstat></d:response>
  <d:response><d:href>/remote.php/dav/files/ann/a%26b.txt</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>42</d:getcontentlength><d:getcontenttype>text/plain</d:getcontenttype></d:prop></d:propstat></d:response>
</d:multistatus>`;
  const entries = parsePropfind(xml, '/remote.php/dav/files/ann');
  assert.deepEqual(entries.map(e => [e.path, e.isFolder, e.sizeBytes]), [['/My Docs', true, 0], ['/a&b.txt', false, 42]]);
  assert.equal(entries[0].updatedAt, '2024-01-02T10:00:00.000Z');
  const sub = parsePropfind(xml.replace(/files\/ann\/My%20Docs\//, 'files/ann/My%20Docs/'), '/remote.php/dav/files/ann', '/My Docs');
  assert.ok(!sub.some(e => e.path === '/My Docs'));
  assert.equal(encodeDavPath('/My Docs/é.txt'), '/My%20Docs/%C3%A9.txt');
});

await test('Nextcloud: MKCOL, MOVE and DELETE', async () => {
  reset(() => ok('', 201));
  const folder = await nextcloudAdapter.createFolder(nextcloudCreds, { remoteId: '/A b', path: '/A b' }, 'New');
  assert.deepEqual([sent[0].req.method, sent[0].req.url], ['MKCOL', `${NC}/A%20b/New`]);
  assert.equal(folder.path, '/A b/New');

  reset(() => ok('', 201));
  await nextcloudAdapter.rename(nextcloudCreds, { remoteId: '/A b/x.txt', path: '/A b/x.txt', isFolder: false }, 'y é.txt');
  assert.equal(sent[0].req.method, 'MOVE');
  assert.equal(sent[0].req.headers!.Destination, `${NC}/A%20b/y%20%C3%A9.txt`);
  assert.equal(sent[0].req.headers!.Overwrite, 'F');

  reset(() => ok('', 204));
  await nextcloudAdapter.remove(nextcloudCreds, { remoteId: '/A b/y.txt', path: '/A b/y.txt', isFolder: false });
  assert.deepEqual([sent[0].req.method, sent[0].req.url], ['DELETE', `${NC}/A%20b/y.txt`]);
  reset(() => ok('locked', 423));
  await assert.rejects(() => nextcloudAdapter.remove(nextcloudCreds, { remoteId: '/x', path: '/x', isFolder: false }), /delete failed \(423\)/);
});

await test('Nextcloud: small PUT, and chunked upload that is cleaned up on failure', async () => {
  reset(() => ok('', 201));
  await nextcloudAdapter.upload(nextcloudCreds, null, fakeSource(10, 'n.txt'), ctx());
  assert.deepEqual([sent[0].req.method, sent[0].req.url, sent[0].bytes!.length], ['PUT', `${NC}/n.txt`, 10]);

  const size = transfer.WEBDAV_CHUNK_BYTES * 2 + 3;
  reset(() => ok('', 201));
  await nextcloudAdapter.upload(nextcloudCreds, { remoteId: '/D', path: '/D' }, fakeSource(size, 'big.bin'), ctx());
  const methods = sent.map(s => s.req.method);
  assert.deepEqual(methods, ['MKCOL', 'PUT', 'PUT', 'PUT', 'MOVE']);
  assert.match(sent[0].req.url, /\/remote\.php\/dav\/uploads\/ann\/[0-9a-f]{16}$/);
  assert.ok(sent[1].req.url.endsWith('/000001') && sent[3].req.url.endsWith('/000003'));
  assert.ok(sent[4].req.url.endsWith('/.file'));
  assert.equal(sent[4].req.headers!.Destination, `${NC}/D/big.bin`);
  assert.equal(sent[4].req.headers!['OC-Total-Length'], String(size));

  reset(req => (req.method === 'PUT' && req.url.endsWith('/000002') ? ok('full', 507) : ok('', 201)));
  await assert.rejects(() => nextcloudAdapter.upload(nextcloudCreds, null, fakeSource(size, 'big.bin'), ctx()), /rejected the upload \(507\)/);
  assert.equal(sent.at(-1)!.req.method, 'DELETE');
  assert.match(sent.at(-1)!.req.url, /\/dav\/uploads\/ann\//);
});

// ---------------------------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------------------------

await test('vault container round-trips and rejects damaged input', () => {
  const salt = new Uint8Array(16).fill(7);
  const nonce = new Uint8Array(12).fill(9);
  const cipher = new Uint8Array([1, 2, 3, 4, 5]);
  const packed = vault.packCloudContainer(salt, nonce, cipher);
  assert.ok(vault.isCloudContainer(packed));
  const parts = vault.unpackCloudContainer(packed);
  assert.deepEqual([...parts.salt], [...salt]);
  assert.deepEqual([...parts.nonce], [...nonce]);
  assert.deepEqual([...parts.ciphertext], [...cipher]);
  assert.throws(() => vault.unpackCloudContainer(new TextEncoder().encode('not a container at all')), /not a CloudBreak vault file/);
  assert.throws(() => vault.unpackCloudContainer(packed.slice(0, 14)), /truncated/);
  assert.equal(vault.cloudContainerName('a.pdf'), 'a.pdf.cbenc');
  assert.equal(vault.plainNameFromContainer('a.pdf.cbenc'), 'a.pdf');
  assert.equal(vault.plainNameFromContainer('a.pdf'), 'a.pdf');
});

await test('transfer store tracks progress, errors and cancellation', async () => {
  const seen: string[] = [];
  const stop = transferStore.subscribe(() => seen.push(transferStore.getSnapshot().at(-1)?.status ?? ''));
  await transferStore.run({ kind: 'upload', name: 'ok.bin', accountId: 'gdrive' }, async h => { h.onProgress(5, 10); });
  const done = transferStore.getSnapshot().at(-1)!;
  assert.deepEqual([done.status, done.done, done.total], ['done', 10, 10]);

  await assert.rejects(() => transferStore.run({ kind: 'download', name: 'bad.bin', accountId: 'gdrive' }, async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual([transferStore.getSnapshot().at(-1)!.status, transferStore.getSnapshot().at(-1)!.error], ['error', 'boom']);

  const pending = transferStore.run({ kind: 'upload', name: 'slow.bin', accountId: 'gdrive' }, h => new Promise((_, reject) => {
    h.signal.addEventListener('abort', () => reject(new types.TransferCancelledError()));
  }));
  const running = transferStore.getSnapshot().find(j => j.status === 'running')!;
  transferStore.cancel(running.id);
  await assert.rejects(() => pending, types.TransferCancelledError);
  assert.equal(transferStore.getSnapshot().find(j => j.id === running.id)!.status, 'cancelled');
  transferStore.clearFinished();
  assert.equal(transferStore.getSnapshot().length, 0);
  stop();
});

await test('MEGA sign-in asks for a password before contacting MEGA', async () => {
  const { cloudService } = await import('../src/services/cloud/index.ts');
  assert.equal(types.isProviderSupported('MEGA Drive'), true);
  assert.equal(types.isProviderSupported('Dropbox'), true);
  assert.ok(cloudService.providerKinds().includes('MEGA Drive'));
  reset(() => ok({}));
  await assert.rejects(
    () => cloudService.connectAndSync({ provider: 'MEGA Drive', username: 'a@b.c' }),
    /Enter the MEGA password first/,
  );
  assert.equal(sent.length, 0, 'a missing password must not call the cloud proxy');
  assert.equal(cloudService.supportsFileOps('cloudflare_r2'), false);
});

await test('connecting with a pasted token saves it only after a good sync; a 401 saves nothing', async () => {
  const { cloudService, credentialStore } = await import('../src/services/cloud/index.ts');
  await credentialStore.hydrate();

  reset(() => ok('expired', 401));
  await assert.rejects(
    () => cloudService.connectAndSync({ provider: 'Dropbox', accessToken: 'stale' }),
    types.NeedsReconnectError,
  );
  assert.equal(credentialStore.has('dropbox'), false);

  reset(req => {
    if (req.url.endsWith('/users/get_current_account')) return ok({ email: 'me@x.io', name: { display_name: 'Me' } });
    if (req.url.endsWith('/users/get_space_usage')) return ok({ used: 5, allocation: { allocated: 10 } });
    if (req.url.endsWith('/files/list_folder')) return ok({ entries: [{ '.tag': 'file', id: 'id:1', name: 'a.txt', path_display: '/a.txt', size: 3 }], has_more: false });
    return ok({}, 404);
  });
  const connected = await cloudService.connectAndSync({ provider: 'Dropbox', accessToken: ' good ' });
  assert.equal(connected.info.email, 'me@x.io');
  assert.equal(connected.library.files[0].remote?.remoteId, 'id:1');
  assert.equal(sent[0].req.headers!.Authorization, 'Bearer good');
  assert.equal(credentialStore.get('dropbox')?.authKind, 'token');

  // Saving again with a blank token keeps the saved one.
  sent = [];
  await cloudService.connectAndSync({ provider: 'Dropbox', accessToken: '   ', username: undefined });
  assert.equal(sent[0].req.headers!.Authorization, 'Bearer good');
});

await test('an account flagged needs-reconnect fails fast without touching the network', async () => {
  const { cloudService, credentialStore } = await import('../src/services/cloud/index.ts');
  await credentialStore.save({ accountId: 'gdrive', provider: 'Google Drive', authKind: 'oauth', hasSecret: true, needsReconnect: true, updatedAt: 'now' });
  reset(() => ok({}));
  await assert.rejects(() => cloudService.syncAccount('gdrive'), types.NeedsReconnectError);
  await assert.rejects(
    () => cloudService.uploadFile('gdrive', null, fakeSource(3), ctx()),
    types.NeedsReconnectError,
  );
  assert.equal(sent.length, 0);
  assert.equal(cloudService.hasCredentials('gdrive'), true);
});

console.log(`\n${passed} cloud adapter tests passed (mocked HTTP only; no provider was contacted)`);
