import { ensureCloudHostApproved, cloudRequest, withAuth } from '../http';
import { cloudDownloadToTemp, cloudSendBytes, uploadInChunks, WEBDAV_CHUNK_BYTES } from '../transfer';
import {
  CloudAdapter,
  CloudHttpResponse,
  ProviderAccountInfo,
  ProviderCredentials,
  ProviderSyncResult,
  RemoteEntry,
} from '../types';

const MAX_ENTRIES = 1000;
const MAX_DEPTH = 6;

const LIST_BODY = `<?xml version="1.0"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:getcontentlength/>
    <d:getcontenttype/>
    <d:getlastmodified/>
    <d:resourcetype/>
  </d:prop>
</d:propfind>`;

function requireCreds(creds: ProviderCredentials): { user: string; endpoint: string } {
  const user = creds.username?.trim();
  const endpoint = (creds.endpoint || '').trim().replace(/\/+$/, '');
  if (!user || (!creds.password?.trim() && !creds.hasSecret)) {
    throw new Error('Nextcloud username and app password are required');
  }
  if (!endpoint) throw new Error('Nextcloud WebDAV endpoint is required');
  return { user, endpoint };
}

/** Percent-encode each segment of a `/a/b c` path. */
export function encodeDavPath(path: string): string {
  return path
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function davUrl(endpoint: string, path: string): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  return `${endpoint}${clean === '/' ? '' : encodeDavPath(clean)}`;
}

function childPath(parentPath: string | undefined, name: string): string {
  return `${(parentPath ?? '').replace(/\/+$/, '')}/${name}`;
}

function parentOf(path: string): string {
  return path.split('/').slice(0, -1).join('/');
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** First text value of `<ns:tag>…</ns:tag>` for any namespace prefix. */
function tagText(block: string, tag: string): string | undefined {
  const match = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?${tag}>`, 'i').exec(block);
  return match ? decodeXmlText(match[1].trim()) : undefined;
}

/**
 * Parse a PROPFIND multistatus body into entries relative to the endpoint's path.
 * `basePath` is the URL path of the endpoint (for example `/remote.php/dav/files/ann`), and
 * `folderPath` the path of the collection that was listed (skipped, it is the listing itself).
 */
export function parsePropfind(xml: string, basePath: string, folderPath = ''): RemoteEntry[] {
  const base = decodeURIComponent(basePath).replace(/\/+$/, '');
  const self = folderPath.replace(/\/+$/, '');
  const entries: RemoteEntry[] = [];
  const blocks = xml.match(/<(?:[A-Za-z0-9_-]+:)?response(?:\s[^>]*)?>[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?response>/gi) || [];

  for (const block of blocks) {
    const href = tagText(block, 'href');
    if (!href) continue;
    let pathOnly = href.replace(/^https?:\/\/[^/]+/i, '');
    try {
      pathOnly = decodeURIComponent(pathOnly);
    } catch {
      /* keep the raw path */
    }
    if (!pathOnly.startsWith(base)) continue;
    const relative = (pathOnly.slice(base.length) || '/').replace(/\/+$/, '') || '/';
    if (relative === '/' || relative === self) continue;

    const isFolder = /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block) || /\/$/.test(pathOnly);
    const name = relative.split('/').filter(Boolean).pop() || 'Untitled';
    const modified = tagText(block, 'getlastmodified');
    const modifiedIso = modified && !Number.isNaN(Date.parse(modified)) ? new Date(modified).toISOString() : new Date().toISOString();
    entries.push({
      id: `nc-${btoa(unescape(encodeURIComponent(relative))).replace(/=+/g, '').slice(0, 48)}`,
      remoteId: relative,
      name,
      path: relative,
      isFolder,
      sizeBytes: Number(tagText(block, 'getcontentlength') || 0),
      mimeType: isFolder ? 'inode/directory' : (tagText(block, 'getcontenttype') || 'application/octet-stream'),
      updatedAt: modifiedIso,
    });
  }
  return entries;
}

function expectOk(res: CloudHttpResponse, what: string, ok: number[]): void {
  if (!ok.includes(res.status)) {
    const snippet = res.body.slice(0, 160).replace(/\s+/g, ' ').trim();
    throw new Error(`Nextcloud ${what} failed (${res.status})${snippet ? `: ${snippet}` : ''}`);
  }
}

export async function testNextcloud(creds: ProviderCredentials): Promise<ProviderAccountInfo> {
  const { user, endpoint } = requireCreds(creds);
  await ensureCloudHostApproved(endpoint);
  const res = await cloudRequest(withAuth(creds, {
    method: 'PROPFIND',
    url: endpoint,
    headers: {
      Depth: '0',
      'Content-Type': 'application/xml; charset=utf-8',
    },
    body: `<?xml version="1.0"?>
<d:propfind xmlns:d="DAV:">
  <d:prop><d:displayname/></d:prop>
</d:propfind>`,
  }));
  if (res.status !== 207 && res.status !== 200) {
    throw new Error(`Nextcloud WebDAV auth failed (${res.status})`);
  }
  return {
    email: user.includes('@') ? user : `${user}@nextcloud`,
    displayName: user,
    usedBytes: 0,
    totalBytes: 0,
  };
}

async function listFolder(creds: ProviderCredentials, endpoint: string, folderPath: string): Promise<RemoteEntry[]> {
  const res = await cloudRequest(withAuth(creds, {
    method: 'PROPFIND',
    url: davUrl(endpoint, folderPath || '/'),
    headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
    body: LIST_BODY,
  }));
  if (res.status !== 207 && res.status !== 200) throw new Error(`Nextcloud list failed (${res.status})`);
  return parsePropfind(res.body, new URL(endpoint).pathname, folderPath);
}

export async function syncNextcloud(creds: ProviderCredentials): Promise<ProviderSyncResult> {
  const { endpoint } = requireCreds(creds);
  const account = await testNextcloud(creds);
  const entries: RemoteEntry[] = [];
  let level = [''];
  for (let depth = 0; depth < MAX_DEPTH && level.length && entries.length < MAX_ENTRIES; depth++) {
    const next: string[] = [];
    for (const folderPath of level) {
      if (entries.length >= MAX_ENTRIES) break;
      for (const entry of await listFolder(creds, endpoint, folderPath)) {
        entries.push(entry);
        if (entry.isFolder) next.push(entry.path);
      }
    }
    level = next;
  }
  return { account, entries };
}

function statEntry(path: string, name: string, isFolder: boolean, size: number, mimeType: string): RemoteEntry {
  return {
    id: `nc-${btoa(unescape(encodeURIComponent(path))).replace(/=+/g, '').slice(0, 48)}`,
    remoteId: path,
    name,
    path,
    isFolder,
    sizeBytes: size,
    mimeType: isFolder ? 'inode/directory' : mimeType,
    updatedAt: new Date().toISOString(),
  };
}

function randomId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export const nextcloudAdapter: CloudAdapter = {
  async createFolder(creds, parent, name) {
    const { endpoint } = requireCreds(creds);
    const path = childPath(parent?.path, name);
    const res = await cloudRequest(withAuth(creds, { method: 'MKCOL', url: davUrl(endpoint, path) }));
    expectOk(res, 'create folder', [201]);
    return statEntry(path, name, true, 0, 'inode/directory');
  },

  async rename(creds, target, newName) {
    const { endpoint } = requireCreds(creds);
    const to = childPath(parentOf(target.path), newName);
    const res = await cloudRequest(withAuth(creds, {
      method: 'MOVE',
      url: davUrl(endpoint, target.path),
      headers: { Destination: davUrl(endpoint, to), Overwrite: 'F' },
    }));
    expectOk(res, 'rename', [201, 204]);
    return statEntry(to, newName, target.isFolder, 0, target.mimeType || 'application/octet-stream');
  },

  // Nextcloud keeps deleted files in the user's trash bin when the Deleted files app is enabled (the default).
  async remove(creds, target) {
    const { endpoint } = requireCreds(creds);
    const res = await cloudRequest(withAuth(creds, { method: 'DELETE', url: davUrl(endpoint, target.path) }));
    expectOk(res, 'delete', [200, 204]);
  },

  async upload(creds, parent, source, ctx) {
    const { endpoint } = requireCreds(creds);
    const path = childPath(parent?.path, source.name);
    const finalUrl = davUrl(endpoint, path);

    if (source.size <= WEBDAV_CHUNK_BYTES) {
      ctx.onProgress?.(0, source.size);
      const bytes = await source.read(0, source.size);
      const res = await cloudSendBytes(creds, {
        method: 'PUT',
        url: finalUrl,
        headers: { 'Content-Type': source.mimeType || 'application/octet-stream' },
      }, bytes);
      expectOk(res, 'upload', [200, 201, 204]);
      ctx.onProgress?.(source.size, source.size);
      return statEntry(path, source.name, false, source.size, source.mimeType);
    }

    // Large files use Nextcloud's chunked upload: collect chunks in an upload folder, then MOVE them into place.
    const uploadsBase = endpoint.replace('/dav/files/', '/dav/uploads/');
    if (uploadsBase === endpoint) throw new Error('This WebDAV endpoint does not look like Nextcloud (no /dav/files/ path), so large uploads are not supported.');
    const sessionUrl = `${uploadsBase}/${randomId()}`;
    const make = await cloudRequest(withAuth(creds, {
      method: 'MKCOL',
      url: sessionUrl,
      headers: { Destination: finalUrl, 'OC-Total-Length': String(source.size) },
    }));
    expectOk(make, 'start chunked upload', [201]);

    try {
      await uploadInChunks(source, ctx, WEBDAV_CHUNK_BYTES, async (bytes, _from, _to, index) => cloudSendBytes(creds, {
        method: 'PUT',
        url: `${sessionUrl}/${String(index + 1).padStart(6, '0')}`,
        headers: { Destination: finalUrl, 'OC-Total-Length': String(source.size) },
      }, bytes), { accept: status => status === 200 || status === 201 || status === 204 });

      const done = await cloudRequest(withAuth(creds, {
        method: 'MOVE',
        url: `${sessionUrl}/.file`,
        headers: { Destination: finalUrl, 'OC-Total-Length': String(source.size), Overwrite: 'T' },
      }));
      expectOk(done, 'finish chunked upload', [201, 204]);
    } catch (err) {
      await cloudRequest(withAuth(creds, { method: 'DELETE', url: sessionUrl })).catch(() => undefined);
      throw err;
    }
    return statEntry(path, source.name, false, source.size, source.mimeType);
  },

  async download(creds, file, ctx) {
    const { endpoint } = requireCreds(creds);
    return cloudDownloadToTemp(creds, { method: 'GET', url: davUrl(endpoint, file.path) }, file.name, ctx);
  },
};
