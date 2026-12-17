import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import type { CloudProviderId, FileItem, FolderItem } from '../types';
import {
  blobSource,
  cloudService,
  credentialStore,
  isNeedsReconnect,
  TransferCancelledError,
  transferStore,
} from '../services/cloud';
import { localFs } from '../services/localFsBridge';
import { rustBridge } from '../services/rustBridge';
import {
  cloudContainerName,
  isCloudContainer,
  openFromCloud,
  plainNameFromContainer,
  sealForCloud,
} from '../utils/cloudVault';

interface Options {
  files: FileItem[];
  setFiles: Dispatch<SetStateAction<FileItem[]>>;
  setFolders: Dispatch<SetStateAction<FolderItem[]>>;
  showToast: (message: string) => void;
  isVaultUnlocked: boolean;
  /** Re-list an account from the provider (used after folder renames and deletes, which change many paths). */
  refreshAccount: (accountId: CloudProviderId) => Promise<void>;
}

export interface CloudFileOps {
  /** True when the account is connected live and its files can be changed. */
  isLive: (accountId: CloudProviderId) => boolean;
  uploadFiles: (accountId: CloudProviderId, parent: FolderItem | null, picked: File[]) => Promise<void>;
  downloadFile: (file: FileItem) => Promise<void>;
  createFolder: (accountId: CloudProviderId, parent: FolderItem | null, name: string) => Promise<FolderItem | null>;
  renameFile: (file: FileItem, name: string) => Promise<void>;
  renameFolder: (folder: FolderItem, name: string) => Promise<boolean>;
  deleteFiles: (targets: FileItem[]) => Promise<string[]>;
  deleteFolders: (targets: FolderItem[]) => Promise<string[]>;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return btoa(binary);
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'bin' : 'bin';
}

/** Upload, download, create, rename and delete on live cloud accounts, with progress in the transfer tray. */
export function useCloudFileOps({
  files, setFiles, setFolders, showToast, isVaultUnlocked, refreshAccount,
}: Options): CloudFileOps {
  const isLive = useCallback((accountId: CloudProviderId): boolean => {
    return accountId !== 'all' && accountId !== 'vault' && cloudService.supportsFileOps(accountId)
      && !credentialStore.get(accountId)?.needsReconnect;
  }, []);

  const failToast = useCallback((action: string, err: unknown) => {
    if (err instanceof TransferCancelledError) {
      showToast(`${action} cancelled`);
    } else if (isNeedsReconnect(err)) {
      showToast(`${action} failed: the account needs to be reconnected. Open its settings to sign in again.`);
    } else {
      showToast(`${action} failed: ${message(err)}`);
    }
  }, [showToast]);

  const uploadFiles = useCallback(async (accountId: CloudProviderId, parent: FolderItem | null, picked: File[]) => {
    const unlocked = isVaultUnlocked || (await rustBridge.isVaultUnlocked());
    const isNextcloud = credentialStore.get(accountId)?.provider === 'Nextcloud';
    let uploaded = 0;
    let sealed = 0;

    for (const original of picked) {
      let blob: Blob = original;
      let name = original.name;
      let encryption: FileItem['encryption'] | null = null;

      if (unlocked) {
        if (original.size > rustBridge.getMaxSessionBytes()) {
          const limit = Math.round(rustBridge.getMaxSessionBytes() / (1024 * 1024));
          if (!window.confirm(`“${original.name}” is larger than ${limit} MB, which is the most the vault can encrypt in the app. Upload it without encryption?`)) {
            continue;
          }
        } else {
          try {
            const sealedFile = await sealForCloud(new Uint8Array(await original.arrayBuffer()));
            blob = new Blob([Uint8Array.from(sealedFile.container)], { type: 'application/octet-stream' });
            name = cloudContainerName(original.name);
            encryption = {
              isEncrypted: true,
              algorithm: 'AES-256-GCM',
              keyFingerprint: sealedFile.keyFingerprint,
              checksumSha256: sealedFile.sha256,
              encryptedAt: new Date().toISOString(),
              zeroKnowledgeVerified: true,
              originalMimeType: original.type || 'application/octet-stream',
            };
          } catch (err) {
            showToast(`Could not encrypt ${original.name}: ${message(err)}. It was not uploaded.`);
            continue;
          }
        }
      }

      const clash = files.find(f => f.accountId === accountId && f.folderId === parent?.id && f.name === name);
      if (clash && isNextcloud && !window.confirm(`“${name}” already exists in this folder. Replace it?`)) continue;

      try {
        const item = await transferStore.run(
          { kind: 'upload', name, accountId, total: blob.size },
          handle => cloudService.uploadFile(
            accountId,
            parent,
            blobSource(blob, name, blob.type || 'application/octet-stream'),
            { transferId: handle.id, signal: handle.signal, onProgress: handle.onProgress },
          ),
        );
        const added: FileItem = encryption
          ? { ...item, encryption, tags: [...item.tags, 'Encrypted'] }
          : item;
        setFiles(prev => [added, ...prev.filter(f => f.id !== added.id)]);
        uploaded += 1;
        if (encryption) sealed += 1;
      } catch (err) {
        failToast(`Upload of ${name}`, err);
        if (isNeedsReconnect(err)) break;
      }
    }

    if (uploaded) {
      showToast(sealed === uploaded
        ? `Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'}, encrypted with your vault key`
        : `Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'}${sealed ? ` (${sealed} encrypted)` : ''}`);
    }
  }, [failToast, files, isVaultUnlocked, setFiles, showToast]);

  const downloadFile = useCallback(async (file: FileItem) => {
    if (!isTauri()) {
      showToast('Downloading from a cloud account needs the desktop app');
      return;
    }
    let tempPath: string | null = null;
    let stagedPath: string | null = null;
    try {
      const downloaded = await transferStore.run(
        { kind: 'download', name: file.name, accountId: file.accountId, total: file.sizeBytes },
        handle => cloudService.downloadFile(file, { transferId: handle.id, signal: handle.signal, onProgress: handle.onProgress }),
      );
      tempPath = downloaded.path;
      let saveFrom = downloaded.path;
      let saveName = downloaded.fileName;

      if (downloaded.fileName.toLowerCase().endsWith('.cbenc') && downloaded.sizeBytes <= rustBridge.getMaxSessionBytes() + 1024) {
        const raw = base64ToBytes(await invoke<string>('media_read_temp', { req: { path: downloaded.path } }));
        if (isCloudContainer(raw)) {
          if (!(isVaultUnlocked || (await rustBridge.isVaultUnlocked()))) {
            showToast('This file is encrypted with your vault. Unlock the vault to download it decrypted.');
            return;
          }
          const plain = await openFromCloud(raw);
          saveName = plainNameFromContainer(downloaded.fileName);
          stagedPath = await invoke<string>('media_stage_temp', {
            req: { dataBase64: bytesToBase64(plain), extension: extensionOf(saveName) },
          });
          saveFrom = stagedPath;
        }
      }

      const saved = await localFs.saveFromTemp(saveFrom, saveName);
      showToast(saved ? `Saved “${saved.name}”` : 'Download cancelled');
    } catch (err) {
      failToast(`Download of ${file.name}`, err);
    } finally {
      for (const path of [tempPath, stagedPath]) {
        if (path) void invoke('media_cleanup_temp', { req: { path } }).catch(() => undefined);
      }
    }
  }, [failToast, isVaultUnlocked, showToast]);

  const createFolder = useCallback(async (accountId: CloudProviderId, parent: FolderItem | null, name: string) => {
    try {
      const folder = await cloudService.createFolder(accountId, parent, name);
      setFolders(prev => [...prev.filter(f => f.id !== folder.id), folder]);
      showToast(`Created folder “${name}”`);
      return folder;
    } catch (err) {
      failToast(`Creating “${name}”`, err);
      return null;
    }
  }, [failToast, setFolders, showToast]);

  const renameFile = useCallback(async (file: FileItem, name: string) => {
    try {
      const entry = await cloudService.renameItem(file, false, name);
      setFiles(prev => prev.map(f => (f.id === file.id
        ? {
            ...f,
            name: entry.name,
            updatedAt: new Date().toISOString(),
            remote: f.remote
              ? { ...f.remote, path: entry.path, remoteId: f.remote.remoteId === f.remote.path ? entry.path : f.remote.remoteId }
              : f.remote,
          }
        : f)));
      showToast(`Renamed to “${entry.name}”`);
    } catch (err) {
      failToast('Rename', err);
    }
  }, [failToast, setFiles, showToast]);

  const renameFolder = useCallback(async (folder: FolderItem, name: string) => {
    try {
      const entry = await cloudService.renameItem(folder, true, name);
      await refreshAccount(folder.accountId);
      showToast(`Renamed to “${entry.name}”`);
      return true;
    } catch (err) {
      failToast('Rename', err);
      return false;
    }
  }, [failToast, refreshAccount, showToast]);

  const deleteFiles = useCallback(async (targets: FileItem[]) => {
    if (!targets.length) return [];
    const label = targets.length === 1 ? `“${targets[0].name}”` : `${targets.length} files`;
    if (!window.confirm(`Move ${label} to the cloud account's trash?`)) return [];
    const removed: string[] = [];
    for (const target of targets) {
      try {
        await cloudService.deleteItem(target, false);
        removed.push(target.id);
      } catch (err) {
        failToast(`Deleting ${target.name}`, err);
        if (isNeedsReconnect(err)) break;
      }
    }
    if (removed.length) {
      setFiles(prev => prev.filter(f => !removed.includes(f.id)));
      showToast(removed.length === 1 ? 'Moved to the cloud trash' : `Moved ${removed.length} files to the cloud trash`);
    }
    return removed;
  }, [failToast, setFiles, showToast]);

  const deleteFolders = useCallback(async (targets: FolderItem[]) => {
    const removed: string[] = [];
    for (const target of targets) {
      try {
        await cloudService.deleteItem(target, true);
        removed.push(target.id);
      } catch (err) {
        failToast(`Deleting ${target.name}`, err);
        if (isNeedsReconnect(err)) break;
      }
    }
    if (removed.length) {
      const accountIds = new Set(targets.filter(t => removed.includes(t.id)).map(t => t.accountId));
      for (const accountId of accountIds) await refreshAccount(accountId);
      showToast(removed.length === 1 ? 'Moved the folder to the cloud trash' : `Moved ${removed.length} folders to the cloud trash`);
    }
    return removed;
  }, [failToast, refreshAccount, showToast]);

  return { isLive, uploadFiles, downloadFile, createFolder, renameFile, renameFolder, deleteFiles, deleteFolders };
}
