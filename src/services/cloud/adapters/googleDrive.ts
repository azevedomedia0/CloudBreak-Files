import { cloudJson, cloudRequest, withAuth } from '../http';
import { cloudDownloadToTemp, cloudSendBytes, header, UPLOAD_CHUNK_BYTES, uploadInChunks } from '../transfer';
import {
  CloudAdapter,
  ProviderAccountInfo,
  ProviderCredentials,
  ProviderSyncResult,
  RemoteEntry,
  RemoteRef,
} from '../types';

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,webContentLink,thumbnailLink,parents';
const MAX_ENTRIES = 1000;

interface DriveAbout {
  user?: { emailAddress?: string; displayName?: string };
  storageQuota?: { usage?: string; limit?: string };
}

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  webContentLink?: string;
  thumbnailLink?: string;
  parents?: string[];
}

interface DriveList {
  files?: DriveFile[];
  nextPageToken?: string;
}

/** Google-native documents have no bytes of their own, so they download as an export. */
const EXPORT_TYPES: Record<string, { mime: string; ext: string }> = {
  'application/vnd.google-apps.document': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' },
  'application/vnd.google-apps.spreadsheet': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' },
  'application/vnd.google-apps.presentation': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx' },
  'application/vnd.google-apps.drawing': { mime: 'image/png', ext: 'png' },
};

function requireSignIn(creds: ProviderCredentials): void {
  if (!creds.accessToken?.trim() && !creds.hasSecret) throw new Error('Sign in to Google Drive first');
}

function base(creds: ProviderCredentials): string {
  return (creds.endpoint || 'https://www.googleapis.com/drive/v3').replace(/\/+$/, '');
}

function uploadBase(creds: ProviderCredentials): string {
  return base(creds).replace('/drive/v3', '/upload/drive/v3');
}

function toEntry(file: DriveFile, path: string): RemoteEntry {
  const isFolder = file.mimeType === FOLDER_MIME;
  return {
    id: `gd-${file.id}`,
    remoteId: file.id,
    name: file.name,
    path,
    isFolder,
    sizeBytes: Number(file.size || 0),
    mimeType: isFolder ? 'inode/directory' : file.mimeType,
    updatedAt: file.modifiedTime || new Date().toISOString(),
    downloadUrl: file.webContentLink,
    thumbnailUrl: file.thumbnailLink,
  };
}

function joinPath(parentPath: string, name: string): string {
  return `${parentPath.replace(/\/+$/, '')}/${name}`;
}

export async function testGoogleDrive(creds: ProviderCredentials): Promise<ProviderAccountInfo> {
  requireSignIn(creds);
  const about = await cloudJson<DriveAbout>(withAuth(creds, {
    method: 'GET',
    url: `${base(creds)}/about?fields=user,storageQuota`,
  }));
  return {
    email: about.user?.emailAddress || 'unknown@drive',
    displayName: about.user?.displayName,
    usedBytes: Number(about.storageQuota?.usage || 0),
    totalBytes: Number(about.storageQuota?.limit || 0) || 15 * 1024 ** 3,
  };
}

/** Resolve each file's path from its parent chain. Files whose parent was not listed sit at the root. */
export function buildDrivePaths(files: DriveFile[]): RemoteEntry[] {
  const byId = new Map(files.map(f => [f.id, f]));
  const cache = new Map<string, string>();
  const pathOf = (file: DriveFile, seen: Set<string> = new Set()): string => {
    const cached = cache.get(file.id);
    if (cached) return cached;
    const parent = file.parents?.map(id => byId.get(id)).find(Boolean);
    let path: string;
    if (!parent || seen.has(parent.id)) {
      path = `/${file.name}`;
    } else {
      seen.add(file.id);
      path = joinPath(pathOf(parent, seen), file.name);
    }
    cache.set(file.id, path);
    return path;
  };
  return files.map(file => toEntry(file, pathOf(file)));
}

export async function syncGoogleDrive(creds: ProviderCredentials): Promise<ProviderSyncResult> {
  requireSignIn(creds);
  const account = await testGoogleDrive(creds);
  const files: DriveFile[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      pageSize: '200',
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      q: 'trashed=false',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const page = await cloudJson<DriveList>(withAuth(creds, {
      method: 'GET',
      url: `${base(creds)}/files?${params}`,
    }));
    files.push(...(page.files || []));
    pageToken = page.nextPageToken;
  } while (pageToken && files.length < MAX_ENTRIES);

  return { account, entries: buildDrivePaths(files) };
}

export const googleDriveAdapter: CloudAdapter = {
  async createFolder(creds, parent, name) {
    const created = await cloudJson<DriveFile>(withAuth(creds, {
      method: 'POST',
      url: `${base(creds)}/files?fields=${FILE_FIELDS}&supportsAllDrives=true`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        ...(parent ? { parents: [parent.remoteId] } : {}),
      }),
    }));
    return toEntry(created, joinPath(parent?.path ?? '', name));
  },

  async rename(creds, target, newName) {
    const updated = await cloudJson<DriveFile>(withAuth(creds, {
      method: 'PATCH',
      url: `${base(creds)}/files/${encodeURIComponent(target.remoteId)}?fields=${FILE_FIELDS}&supportsAllDrives=true`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newName }),
    }));
    const parentPath = target.path.split('/').slice(0, -1).join('/');
    return toEntry(updated, joinPath(parentPath, newName));
  },

  async remove(creds, target) {
    await cloudJson(withAuth(creds, {
      method: 'PATCH',
      url: `${base(creds)}/files/${encodeURIComponent(target.remoteId)}?supportsAllDrives=true&fields=id`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    }));
  },

  async upload(creds, parent, source, ctx) {
    const start = await cloudRequest(withAuth(creds, {
      method: 'POST',
      url: `${uploadBase(creds)}/files?uploadType=resumable&supportsAllDrives=true&fields=${FILE_FIELDS}`,
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': source.mimeType || 'application/octet-stream',
        'X-Upload-Content-Length': String(source.size),
      },
      body: JSON.stringify({
        name: source.name,
        ...(parent ? { parents: [parent.remoteId] } : {}),
      }),
    }));
    if (start.status !== 200) {
      throw new Error(`Google Drive refused the upload (${start.status}): ${start.body.slice(0, 160)}`);
    }
    const sessionUrl = header(start, 'location');
    if (!sessionUrl) throw new Error('Google Drive did not return an upload session');

    const last = await uploadInChunks(source, ctx, UPLOAD_CHUNK_BYTES, async (bytes, from, to) => {
      const range = source.size === 0 ? 'bytes */0' : `bytes ${from}-${to - 1}/${source.size}`;
      return cloudSendBytes(creds, {
        method: 'PUT',
        url: sessionUrl,
        headers: { 'Content-Range': range, 'Content-Type': source.mimeType || 'application/octet-stream' },
      }, bytes);
    }, { accept: status => status === 200 || status === 201 || status === 308 });

    if (!last || (last.status !== 200 && last.status !== 201)) {
      throw new Error(`Google Drive upload did not finish (${last?.status ?? 'no response'})`);
    }
    return toEntry(JSON.parse(last.body) as DriveFile, joinPath(parent?.path ?? '', source.name));
  },

  async download(creds, file, ctx) {
    const exportType = file.mimeType ? EXPORT_TYPES[file.mimeType] : undefined;
    if (file.mimeType?.startsWith('application/vnd.google-apps.') && !exportType) {
      throw new Error('This Google item (a shortcut, form or folder) has no file to download');
    }
    const id = encodeURIComponent(file.remoteId);
    const url = exportType
      ? `${base(creds)}/files/${id}/export?mimeType=${encodeURIComponent(exportType.mime)}`
      : `${base(creds)}/files/${id}?alt=media&supportsAllDrives=true`;
    const fileName = exportType && !file.name.toLowerCase().endsWith(`.${exportType.ext}`)
      ? `${file.name}.${exportType.ext}`
      : file.name;
    return cloudDownloadToTemp(creds, { method: 'GET', url }, fileName, ctx);
  },
};
