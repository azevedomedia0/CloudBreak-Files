import { CloudProviderId, FileItem, FolderItem } from '../../types';
import { guessCategory, RemoteEntry } from './types';

export interface MappedCloudLibrary {
  folders: FolderItem[];
  files: FileItem[];
}

/** One remote file as an app FileItem. */
export function fileItemFromEntry(
  accountId: CloudProviderId,
  entry: RemoteEntry,
  folderId: string | undefined,
  folderPath: string,
): FileItem {
  return {
    id: entry.id,
    name: entry.name,
    folderId,
    folderPath,
    accountId,
    sizeBytes: entry.sizeBytes,
    category: guessCategory(entry.mimeType, entry.name),
    mimeType: entry.mimeType || 'application/octet-stream',
    updatedAt: entry.updatedAt,
    thumbnailUrl: entry.thumbnailUrl,
    url: entry.downloadUrl || entry.thumbnailUrl || '',
    starred: false,
    tags: ['Live sync'],
    encryption: {
      isEncrypted: false,
      algorithm: 'TLS in transit',
      keyFingerprint: 'Provider-managed',
      checksumSha256: 'pending',
      zeroKnowledgeVerified: false,
    },
    version: 1,
    remote: entry.remoteId
      ? { remoteId: entry.remoteId, path: entry.path, mimeType: entry.mimeType }
      : undefined,
  };
}

/** Convert a flat remote listing into app FolderItem / FileItem records. */
export function mapRemoteEntries(
  accountId: CloudProviderId,
  entries: RemoteEntry[],
): MappedCloudLibrary {
  const folders: FolderItem[] = [];
  const files: FileItem[] = [];
  const folderIdByPath = new Map<string, string>();
  // Folder entries can arrive after their children, so look a folder up before inventing one.
  const declared = new Map(
    entries.filter(e => e.isFolder).map(e => [e.path.replace(/\/+$/, '') || '/', e] as const),
  );

  const ensureFolder = (path: string, name: string, id?: string, remoteId?: string): string => {
    const normalized = path.replace(/\/+$/, '') || '/';
    const existing = folderIdByPath.get(normalized);
    if (existing) return existing;
    const known = declared.get(normalized);
    id = id ?? known?.id;
    remoteId = remoteId ?? known?.remoteId;
    name = known?.name ?? name;
    const folderId = id || `${accountId}-folder-${btoa(normalized).replace(/=+/g, '').slice(0, 40)}`;
    folderIdByPath.set(normalized, folderId);
    const parentPath = normalized.split('/').slice(0, -1).join('/') || '';
    const parentId = parentPath && parentPath !== normalized
      ? ensureFolder(parentPath, parentPath.split('/').filter(Boolean).pop() || 'Root')
      : undefined;
    folders.push({
      id: folderId,
      name,
      accountId,
      parentId,
      itemCount: 0,
      remote: remoteId ? { remoteId, path: normalized } : undefined,
    });
    return folderId;
  };

  for (const entry of entries) {
    if (entry.isFolder) {
      ensureFolder(entry.path, entry.name, entry.id, entry.remoteId);
    }
  }

  for (const entry of entries) {
    if (entry.isFolder) continue;
    const parentPath = entry.path.split('/').slice(0, -1).join('/') || '/';
    const folderId = parentPath && parentPath !== '/'
      ? ensureFolder(parentPath, parentPath.split('/').filter(Boolean).pop() || 'Root')
      : undefined;
    files.push(fileItemFromEntry(accountId, entry, folderId, parentPath || '/'));
  }

  for (const folder of folders) {
    folder.itemCount = files.filter(f => f.folderId === folder.id).length
      + folders.filter(f => f.parentId === folder.id).length;
  }

  return { folders, files };
}
