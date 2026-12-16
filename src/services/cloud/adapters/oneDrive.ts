import { cloudJson, cloudRequest, withAuth } from '../http';
import { cloudDownloadToTemp, cloudSendBytes, UPLOAD_CHUNK_BYTES, uploadInChunks } from '../transfer';
import {
  CloudAdapter,
  ProviderAccountInfo,
  ProviderCredentials,
  ProviderSyncResult,
  RemoteEntry,
} from '../types';

const MAX_ENTRIES = 1000;
const MAX_DEPTH = 6;

interface GraphDrive {
  owner?: { user?: { email?: string; displayName?: string } };
  quota?: { used?: number; total?: number };
}

interface GraphItem {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  folder?: Record<string, unknown>;
  file?: { mimeType?: string };
  '@microsoft.graph.downloadUrl'?: string;
  thumbnails?: Array<{ medium?: { url?: string } }>;
}

interface GraphList {
  value?: GraphItem[];
  '@odata.nextLink'?: string;
}

function requireSignIn(creds: ProviderCredentials): void {
  if (!creds.accessToken?.trim() && !creds.hasSecret) throw new Error('Sign in to OneDrive first');
}

function graphBase(creds: ProviderCredentials): string {
  return (creds.endpoint || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
}

function joinPath(parentPath: string, name: string): string {
  return `${parentPath.replace(/\/+$/, '')}/${name}`;
}

function toEntry(item: GraphItem, path: string): RemoteEntry {
  const isFolder = !!item.folder;
  return {
    id: `od-${item.id}`,
    remoteId: item.id,
    name: item.name,
    path,
    isFolder,
    sizeBytes: item.size || 0,
    mimeType: isFolder ? 'inode/directory' : (item.file?.mimeType || 'application/octet-stream'),
    updatedAt: item.lastModifiedDateTime || new Date().toISOString(),
    downloadUrl: item['@microsoft.graph.downloadUrl'],
    thumbnailUrl: item.thumbnails?.[0]?.medium?.url,
  };
}

export async function testOneDrive(creds: ProviderCredentials): Promise<ProviderAccountInfo> {
  requireSignIn(creds);
  const drive = await cloudJson<GraphDrive>(withAuth(creds, {
    method: 'GET',
    url: `${graphBase(creds)}/me/drive`,
  }));
  return {
    email: drive.owner?.user?.email || 'unknown@onedrive',
    displayName: drive.owner?.user?.displayName,
    usedBytes: drive.quota?.used || 0,
    totalBytes: drive.quota?.total || 5 * 1024 ** 3,
  };
}

async function listChildren(creds: ProviderCredentials, folderId: string | null): Promise<GraphItem[]> {
  const items: GraphItem[] = [];
  let url: string | undefined = folderId
    ? `${graphBase(creds)}/me/drive/items/${encodeURIComponent(folderId)}/children?$top=200&$expand=thumbnails`
    : `${graphBase(creds)}/me/drive/root/children?$top=200&$expand=thumbnails`;
  while (url && items.length < MAX_ENTRIES) {
    const page: GraphList = await cloudJson<GraphList>(withAuth(creds, { method: 'GET', url }));
    items.push(...(page.value || []));
    url = page['@odata.nextLink'];
  }
  return items;
}

/** Walks the folder tree breadth first, up to a fixed number of entries and levels. */
export async function syncOneDrive(creds: ProviderCredentials): Promise<ProviderSyncResult> {
  requireSignIn(creds);
  const account = await testOneDrive(creds);
  const entries: RemoteEntry[] = [];
  let level: Array<{ id: string | null; path: string }> = [{ id: null, path: '' }];

  for (let depth = 0; depth < MAX_DEPTH && level.length && entries.length < MAX_ENTRIES; depth++) {
    const next: Array<{ id: string; path: string }> = [];
    for (const folder of level) {
      if (entries.length >= MAX_ENTRIES) break;
      for (const item of await listChildren(creds, folder.id)) {
        const entry = toEntry(item, joinPath(folder.path, item.name));
        entries.push(entry);
        if (entry.isFolder) next.push({ id: item.id, path: entry.path });
      }
    }
    level = next;
  }
  return { account, entries };
}

function itemUrl(creds: ProviderCredentials, id: string): string {
  return `${graphBase(creds)}/me/drive/items/${encodeURIComponent(id)}`;
}

function parentChildrenUrl(creds: ProviderCredentials, parentId: string | undefined): string {
  return parentId
    ? `${itemUrl(creds, parentId)}/children`
    : `${graphBase(creds)}/me/drive/root/children`;
}

/** `root:/name:` or `items/{id}:/name:` addressing for a new item. */
function namedUrl(creds: ProviderCredentials, parentId: string | undefined, name: string, suffix: string): string {
  const base = parentId ? itemUrl(creds, parentId) : `${graphBase(creds)}/me/drive/root`;
  return `${base}:/${encodeURIComponent(name)}:/${suffix}`;
}

export const oneDriveAdapter: CloudAdapter = {
  async createFolder(creds, parent, name) {
    const created = await cloudJson<GraphItem>(withAuth(creds, {
      method: 'POST',
      url: parentChildrenUrl(creds, parent?.remoteId),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
    }));
    return toEntry(created, joinPath(parent?.path ?? '', created.name));
  },

  async rename(creds, target, newName) {
    const updated = await cloudJson<GraphItem>(withAuth(creds, {
      method: 'PATCH',
      url: itemUrl(creds, target.remoteId),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newName }),
    }));
    const parentPath = target.path.split('/').slice(0, -1).join('/');
    return toEntry(updated, joinPath(parentPath, updated.name));
  },

  // Graph deletes move the item to the OneDrive recycle bin.
  async remove(creds, target) {
    const res = await cloudRequest(withAuth(creds, { method: 'DELETE', url: itemUrl(creds, target.remoteId) }));
    if (res.status !== 204 && res.status !== 200) {
      throw new Error(`OneDrive could not delete this item (${res.status}): ${res.body.slice(0, 160)}`);
    }
  },

  async upload(creds, parent, source, ctx) {
    const path = joinPath(parent?.path ?? '', source.name);

    if (source.size === 0) {
      const res = await cloudSendBytes(creds, {
        method: 'PUT',
        url: namedUrl(creds, parent?.remoteId, source.name, 'content'),
        headers: { 'Content-Type': source.mimeType || 'application/octet-stream' },
      }, new Uint8Array(0));
      if (res.status !== 200 && res.status !== 201) throw new Error(`OneDrive upload failed (${res.status})`);
      ctx.onProgress?.(0, 0);
      return toEntry(JSON.parse(res.body) as GraphItem, path);
    }

    const session = await cloudJson<{ uploadUrl?: string }>(withAuth(creds, {
      method: 'POST',
      url: namedUrl(creds, parent?.remoteId, source.name, 'createUploadSession'),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'rename' } }),
    }));
    if (!session.uploadUrl) throw new Error('OneDrive did not return an upload session');
    const uploadUrl = session.uploadUrl;

    // The upload URL is pre-authenticated; sending the account token to it would be rejected.
    const last = await uploadInChunks(source, ctx, UPLOAD_CHUNK_BYTES, (bytes, from, to) => cloudSendBytes(null, {
      method: 'PUT',
      url: uploadUrl,
      headers: { 'Content-Range': `bytes ${from}-${to - 1}/${source.size}` },
    }, bytes), { accept: status => status === 200 || status === 201 || status === 202 });

    if (!last || (last.status !== 200 && last.status !== 201)) throw new Error('OneDrive upload did not finish');
    const item = JSON.parse(last.body) as GraphItem;
    return toEntry(item, joinPath(parent?.path ?? '', item.name));
  },

  async download(creds, file, ctx) {
    return cloudDownloadToTemp(creds, {
      method: 'GET',
      url: `${itemUrl(creds, file.remoteId)}/content`,
    }, file.name, ctx);
  },
};
