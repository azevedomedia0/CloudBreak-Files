import { cloudJson, withAuth } from '../http';
import { cloudDownloadToTemp, cloudSendBytes, UPLOAD_CHUNK_BYTES, uploadInChunks } from '../transfer';
import {
  CloudAdapter,
  ProviderAccountInfo,
  ProviderCredentials,
  ProviderSyncResult,
  RemoteEntry,
} from '../types';

const CONTENT_BASE = 'https://content.dropboxapi.com/2';
const MAX_ENTRIES = 1000;

interface DropboxAccount {
  email?: string;
  name?: { display_name?: string };
}

interface DropboxSpace {
  used?: number;
  allocation?: { allocated?: number };
}

interface DropboxEntry {
  '.tag': 'file' | 'folder' | string;
  id: string;
  name: string;
  path_display?: string;
  size?: number;
  client_modified?: string;
  server_modified?: string;
}

interface DropboxList {
  entries?: DropboxEntry[];
  cursor?: string;
  has_more?: boolean;
}

function requireSignIn(creds: ProviderCredentials): void {
  if (!creds.accessToken?.trim() && !creds.hasSecret) throw new Error('Sign in to Dropbox first');
}

function apiBase(creds: ProviderCredentials): string {
  return (creds.endpoint || 'https://api.dropboxapi.com/2').replace(/\/+$/, '');
}

/** `Dropbox-API-Arg` is an HTTP header, so every non-ASCII character must be a \u escape. */
export function dropboxArg(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function toEntry(item: DropboxEntry, fallbackPath?: string): RemoteEntry {
  const isFolder = item['.tag'] === 'folder';
  return {
    id: `db-${item.id.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    remoteId: item.id,
    name: item.name,
    path: item.path_display || fallbackPath || `/${item.name}`,
    isFolder,
    sizeBytes: item.size || 0,
    mimeType: isFolder ? 'inode/directory' : 'application/octet-stream',
    updatedAt: item.server_modified || item.client_modified || new Date().toISOString(),
  };
}

function childPath(parentPath: string | undefined, name: string): string {
  return `${(parentPath ?? '').replace(/\/+$/, '')}/${name}`;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export async function testDropbox(creds: ProviderCredentials): Promise<ProviderAccountInfo> {
  requireSignIn(creds);
  const account = await cloudJson<DropboxAccount>(withAuth(creds, {
    method: 'POST',
    url: `${apiBase(creds)}/users/get_current_account`,
    headers: JSON_HEADERS,
    body: 'null',
  }));
  const space = await cloudJson<DropboxSpace>(withAuth(creds, {
    method: 'POST',
    url: `${apiBase(creds)}/users/get_space_usage`,
    headers: JSON_HEADERS,
    body: 'null',
  }));
  return {
    email: account.email || 'unknown@dropbox',
    displayName: account.name?.display_name,
    usedBytes: space.used || 0,
    totalBytes: space.allocation?.allocated || 2 * 1024 ** 3,
  };
}

export async function syncDropbox(creds: ProviderCredentials): Promise<ProviderSyncResult> {
  requireSignIn(creds);
  const account = await testDropbox(creds);
  const entries: RemoteEntry[] = [];

  let list = await cloudJson<DropboxList>(withAuth(creds, {
    method: 'POST',
    url: `${apiBase(creds)}/files/list_folder`,
    headers: JSON_HEADERS,
    body: JSON.stringify({ path: '', recursive: true, limit: 200 }),
  }));
  entries.push(...(list.entries || []).map(item => toEntry(item)));
  while (list.has_more && list.cursor && entries.length < MAX_ENTRIES) {
    list = await cloudJson<DropboxList>(withAuth(creds, {
      method: 'POST',
      url: `${apiBase(creds)}/files/list_folder/continue`,
      headers: JSON_HEADERS,
      body: JSON.stringify({ cursor: list.cursor }),
    }));
    entries.push(...(list.entries || []).map(item => toEntry(item)));
  }
  return { account, entries };
}

async function call<T>(creds: ProviderCredentials, route: string, body: unknown): Promise<T> {
  return cloudJson<T>(withAuth(creds, {
    method: 'POST',
    url: `${apiBase(creds)}${route}`,
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  }));
}

export const dropboxAdapter: CloudAdapter = {
  async createFolder(creds, parent, name) {
    const path = childPath(parent?.path, name);
    const result = await call<{ metadata: DropboxEntry }>(creds, '/files/create_folder_v2', { path, autorename: false });
    return toEntry(result.metadata, path);
  },

  async rename(creds, target, newName) {
    const parentPath = target.path.split('/').slice(0, -1).join('/');
    const to = childPath(parentPath, newName);
    const result = await call<{ metadata: DropboxEntry }>(creds, '/files/move_v2', {
      from_path: target.remoteId || target.path,
      to_path: to,
      autorename: false,
    });
    return toEntry(result.metadata, to);
  },

  // Deleted Dropbox files stay recoverable from the website's "Deleted files" for 30 days or longer.
  async remove(creds, target) {
    await call(creds, '/files/delete_v2', { path: target.remoteId || target.path });
  },

  async upload(creds, parent, source, ctx) {
    const path = childPath(parent?.path, source.name);
    const commit = { path, mode: 'add', autorename: true, mute: false };
    const octet = { 'Content-Type': 'application/octet-stream' };

    if (source.size <= UPLOAD_CHUNK_BYTES) {
      ctx.onProgress?.(0, source.size);
      const bytes = await source.read(0, source.size);
      const res = await cloudSendBytes(creds, {
        method: 'POST',
        url: `${CONTENT_BASE}/files/upload`,
        headers: { ...octet, 'Dropbox-API-Arg': dropboxArg(commit) },
      }, bytes);
      if (res.status !== 200) throw new Error(`Dropbox upload failed (${res.status}): ${res.body.slice(0, 160)}`);
      ctx.onProgress?.(source.size, source.size);
      return toEntry(JSON.parse(res.body) as DropboxEntry, path);
    }

    let sessionId = '';
    const last = await uploadInChunks(source, ctx, UPLOAD_CHUNK_BYTES, async (bytes, from, to) => {
      const isLast = to >= source.size;
      if (from === 0) {
        const res = await cloudSendBytes(creds, {
          method: 'POST',
          url: `${CONTENT_BASE}/files/upload_session/start`,
          headers: { ...octet, 'Dropbox-API-Arg': dropboxArg({ close: false }) },
        }, bytes);
        if (res.status === 200) sessionId = (JSON.parse(res.body) as { session_id: string }).session_id;
        return res;
      }
      const cursor = { session_id: sessionId, offset: from };
      if (isLast) {
        return cloudSendBytes(creds, {
          method: 'POST',
          url: `${CONTENT_BASE}/files/upload_session/finish`,
          headers: { ...octet, 'Dropbox-API-Arg': dropboxArg({ cursor, commit }) },
        }, bytes);
      }
      return cloudSendBytes(creds, {
        method: 'POST',
        url: `${CONTENT_BASE}/files/upload_session/append_v2`,
        headers: { ...octet, 'Dropbox-API-Arg': dropboxArg({ cursor, close: false }) },
      }, bytes);
    }, { accept: status => status === 200 });

    if (!last || last.status !== 200) throw new Error('Dropbox upload did not finish');
    return toEntry(JSON.parse(last.body) as DropboxEntry, path);
  },

  async download(creds, file, ctx) {
    return cloudDownloadToTemp(creds, {
      method: 'POST',
      url: `${CONTENT_BASE}/files/download`,
      headers: { 'Dropbox-API-Arg': dropboxArg({ path: file.remoteId || file.path }) },
    }, file.name, ctx);
  },
};
