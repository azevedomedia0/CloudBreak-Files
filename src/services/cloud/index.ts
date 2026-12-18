import { CloudProviderId } from '../../types';
import { dropboxAdapter, syncDropbox, testDropbox } from './adapters/dropbox';
import { googleDriveAdapter, syncGoogleDrive, testGoogleDrive } from './adapters/googleDrive';
import { nextcloudAdapter, syncNextcloud, testNextcloud } from './adapters/nextcloud';
import { oneDriveAdapter, syncOneDrive, testOneDrive } from './adapters/oneDrive';
import { credentialStore } from './credentials';
import { clearMegaBrowserSession, megaCredentials, syncMega, testMega } from './mega';
import { cloudOAuth } from './oauth';
import { fileItemFromEntry, mapRemoteEntries, MappedCloudLibrary } from './mapRemote';
import { CloudProviderId as AccountId, FileItem, FolderItem, RemoteRef } from '../../types';
import {
  accountIdForProvider,
  CloudProviderKind,
  defaultEndpoint,
  CloudAdapter,
  DownloadedFile,
  ProviderAccountInfo,
  ProviderCredentials,
  RemoteEntry,
  TransferContext,
  UploadSource,
  ProviderSyncResult,
  isNeedsReconnect,
  NeedsReconnectError,
} from './types';

export type { CloudProviderKind, ProviderCredentials, ProviderSyncResult } from './types';
export { accountIdForProvider, defaultEndpoint } from './types';
export { credentialStore } from './credentials';
export { cloudOAuth, supportsOAuth } from './oauth';
export type { OAuthProviderStatus } from './oauth';
export { NeedsReconnectError, isNeedsReconnect, TransferCancelledError, blobSource } from './types';
export type { UploadSource, TransferContext } from './types';
export { transferStore } from './transfers';
export type { TransferJob } from './transfers';

function megaInput(creds: ProviderCredentials, mfa?: string) {
  return {
    email: creds.username || '',
    password: creds.password,
    mfa,
    endpoint: creds.endpoint,
    hasSecret: creds.hasSecret,
  };
}

async function testWith(creds: ProviderCredentials, mfa?: string): Promise<ProviderAccountInfo> {
  switch (creds.provider) {
    case 'Google Drive':
      return testGoogleDrive(creds);
    case 'Dropbox':
      return testDropbox(creds);
    case 'OneDrive':
      return testOneDrive(creds);
    case 'MEGA Drive':
      return testMega(megaInput(creds, mfa));
    case 'Nextcloud':
      return testNextcloud(creds);
  }
}

async function syncWith(creds: ProviderCredentials, mfa?: string): Promise<ProviderSyncResult> {
  switch (creds.provider) {
    case 'Google Drive':
      return syncGoogleDrive(creds);
    case 'Dropbox':
      return syncDropbox(creds);
    case 'OneDrive':
      return syncOneDrive(creds);
    case 'MEGA Drive':
      return syncMega(megaInput(creds, mfa));
    case 'Nextcloud':
      return syncNextcloud(creds);
  }
}

function adapterFor(creds: ProviderCredentials): CloudAdapter {
  switch (creds.provider) {
    case 'Google Drive':
      return googleDriveAdapter;
    case 'Dropbox':
      return dropboxAdapter;
    case 'OneDrive':
      return oneDriveAdapter;
    case 'Nextcloud':
      return nextcloudAdapter;
    default:
      throw new Error(`${creds.provider} does not support file operations yet`);
  }
}

function liveCredentials(accountId: AccountId): ProviderCredentials {
  const creds = credentialStore.get(accountId);
  if (!creds) throw new Error('This account is not connected');
  if (creds.needsReconnect) throw new NeedsReconnectError();
  return creds;
}

/** Run a provider call; a rejected sign-in refreshes the saved state so the UI can show "reconnect". */
async function withReconnectCheck<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (isNeedsReconnect(err)) await credentialStore.reload();
    throw err;
  }
}

function parentRef(parent: FolderItem | null): RemoteRef | null {
  if (!parent) return null;
  if (!parent.remote) throw new Error(`“${parent.name}” only exists in CloudBreak, not in the cloud account`);
  return parent.remote;
}

function parentPathOf(path: string): string {
  return path.split('/').slice(0, -1).join('/') || '/';
}

function folderFromEntry(accountId: AccountId, entry: RemoteEntry, parent: FolderItem | null): FolderItem {
  return {
    id: entry.id,
    name: entry.name,
    accountId,
    parentId: parent?.id,
    itemCount: 0,
    remote: { remoteId: entry.remoteId || entry.path, path: entry.path },
  };
}

export const cloudService = {
  /** True for accounts whose files can be uploaded, downloaded and changed. */
  supportsFileOps(accountId: AccountId): boolean {
    const creds = credentialStore.get(accountId);
    return Boolean(creds && creds.provider !== 'MEGA Drive');
  },

  async uploadFile(
    accountId: AccountId,
    parent: FolderItem | null,
    source: UploadSource,
    ctx: TransferContext,
  ): Promise<FileItem> {
    const creds = liveCredentials(accountId);
    const entry = await withReconnectCheck(() => adapterFor(creds).upload(creds, parentRef(parent), source, ctx));
    return fileItemFromEntry(accountId, entry, parent?.id, parentPathOf(entry.path));
  },

  async downloadFile(file: FileItem, ctx: TransferContext): Promise<DownloadedFile> {
    const creds = liveCredentials(file.accountId);
    if (!file.remote) throw new Error('This file is not stored in the cloud account');
    const remote = file.remote;
    return withReconnectCheck(() => adapterFor(creds).download(creds, { ...remote, name: file.name }, ctx));
  },

  async createFolder(accountId: AccountId, parent: FolderItem | null, name: string): Promise<FolderItem> {
    const creds = liveCredentials(accountId);
    const entry = await withReconnectCheck(() => adapterFor(creds).createFolder(creds, parentRef(parent), name));
    return folderFromEntry(accountId, entry, parent);
  },

  async renameItem(item: FileItem | FolderItem, isFolder: boolean, newName: string): Promise<RemoteEntry> {
    const creds = liveCredentials(item.accountId);
    if (!item.remote) throw new Error('This item is not stored in the cloud account');
    const remote = item.remote;
    return withReconnectCheck(() => adapterFor(creds).rename(creds, { ...remote, isFolder }, newName));
  },

  async deleteItem(item: FileItem | FolderItem, isFolder: boolean): Promise<void> {
    const creds = liveCredentials(item.accountId);
    if (!item.remote) throw new Error('This item is not stored in the cloud account');
    const remote = item.remote;
    return withReconnectCheck(() => adapterFor(creds).remove(creds, { ...remote, isFolder }));
  },

  hasCredentials(accountId: CloudProviderId): boolean {
    return credentialStore.has(accountId);
  },

  getCredentials(accountId: CloudProviderId): ProviderCredentials | null {
    return credentialStore.get(accountId);
  },

  async testConnection(creds: ProviderCredentials & { mfa?: string }): Promise<ProviderAccountInfo> {
    return testWith(creds, creds.mfa);
  },

  async connectAndSync(input: Omit<ProviderCredentials, 'updatedAt' | 'accountId'> & {
    accountId?: CloudProviderId;
    mfa?: string;
  }): Promise<{
    accountId: CloudProviderId;
    info: ProviderAccountInfo;
    library: MappedCloudLibrary;
  }> {
    const accountId = input.accountId || accountIdForProvider(input.provider);
    if (input.provider === 'MEGA Drive') {
      const saved = credentialStore.get(accountId);
      const email = input.username?.trim() || saved?.username || '';
      const password = input.password?.trim() || undefined;
      const result = await syncMega({
        email,
        password,
        mfa: input.mfa,
        endpoint: input.endpoint || defaultEndpoint('MEGA Drive'),
        hasSecret: saved?.hasSecret,
      });
      if (credentialStore.usesKeychain()) {
        await credentialStore.reload();
      } else {
        await credentialStore.save(megaCredentials({ email, endpoint: input.endpoint }));
      }
      return {
        accountId,
        info: result.account,
        library: mapRemoteEntries(accountId, result.entries),
      };
    }
    const saved = credentialStore.get(accountId);
    const sameProvider = saved?.provider === input.provider ? saved : null;
    const typedToken = input.accessToken?.trim() || undefined;
    const typedPassword = input.password?.trim() || undefined;
    const typedSecret = Boolean(typedToken || typedPassword);
    const accessToken = typedToken ?? (typedSecret ? undefined : sameProvider?.accessToken);
    const password = typedPassword ?? (typedSecret ? undefined : sameProvider?.password);
    const creds: ProviderCredentials = {
      accountId,
      provider: input.provider,
      accessToken,
      username: input.username,
      password,
      // A blank secret keeps the stored one. On desktop it stays in the keychain and the webview holds
      // none (including OAuth tokens); in the browser preview it is carried over from memory.
      authKind: typedSecret ? undefined : sameProvider?.authKind,
      hasSecret: sameProvider?.hasSecret,
      endpoint: input.endpoint || defaultEndpoint(input.provider),
      updatedAt: new Date().toISOString(),
    };

    const result = await syncWith(creds, input.mfa);
    await credentialStore.save(creds);
    const library = mapRemoteEntries(accountId, result.entries);

    return { accountId, info: result.account, library };
  },

  /** Sign in through the system browser (Google Drive, Dropbox, OneDrive), then load the account. */
  async signInWithOAuth(provider: CloudProviderKind): Promise<{
    accountId: CloudProviderId;
    info: ProviderAccountInfo;
    library: MappedCloudLibrary;
  }> {
    const { accountId } = await cloudOAuth.connect(provider);
    await credentialStore.reload();
    const creds = credentialStore.get(accountId as CloudProviderId);
    if (!creds) throw new Error('Sign-in finished but the account was not saved');
    const result = await syncWith(creds);
    return {
      accountId: creds.accountId,
      info: result.account,
      library: mapRemoteEntries(creds.accountId, result.entries),
    };
  },

  async syncAccount(accountId: CloudProviderId): Promise<{
    info: ProviderAccountInfo;
    library: MappedCloudLibrary;
  } | null> {
    const creds = credentialStore.get(accountId);
    if (!creds) return null;
    if (creds.needsReconnect) throw new NeedsReconnectError();
    let result: ProviderSyncResult;
    try {
      result = await syncWith(creds);
    } catch (err) {
      if (isNeedsReconnect(err)) await credentialStore.reload();
      throw err;
    }
    const library = mapRemoteEntries(accountId, result.entries);
    return { info: result.account, library };
  },

  async disconnect(accountId: CloudProviderId): Promise<void> {
    await credentialStore.remove(accountId);
    if (accountId === 'cloudflare_r2') clearMegaBrowserSession();
  },

  /** Load credentials from the OS keychain (desktop) or localStorage (browser). */
  async hydrateCredentials(): Promise<void> {
    await credentialStore.hydrate();
  },

  providerKinds(): CloudProviderKind[] {
    return ['Google Drive', 'Dropbox', 'OneDrive', 'MEGA Drive', 'Nextcloud'];
  },
};
