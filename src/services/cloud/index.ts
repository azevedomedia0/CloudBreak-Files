import { CloudProviderId } from '../../types';
import { syncDropbox, testDropbox } from './adapters/dropbox';
import { syncGoogleDrive, testGoogleDrive } from './adapters/googleDrive';
import { syncMega, testMega } from './adapters/mega';
import { syncNextcloud, testNextcloud } from './adapters/nextcloud';
import { syncOneDrive, testOneDrive } from './adapters/oneDrive';
import { credentialStore } from './credentials';
import { cloudOAuth } from './oauth';
import { mapRemoteEntries, MappedCloudLibrary } from './mapRemote';
import {
  accountIdForProvider,
  CloudProviderKind,
  defaultEndpoint,
  ProviderAccountInfo,
  ProviderCredentials,
  ProviderSyncResult,
  isNeedsReconnect,
  NeedsReconnectError,
} from './types';

export type { CloudProviderKind, ProviderCredentials, ProviderSyncResult } from './types';
export { accountIdForProvider, defaultEndpoint } from './types';
export { credentialStore } from './credentials';
export { cloudOAuth, supportsOAuth } from './oauth';
export type { OAuthProviderStatus } from './oauth';
export { NeedsReconnectError, isNeedsReconnect } from './types';

async function testWith(creds: ProviderCredentials): Promise<ProviderAccountInfo> {
  switch (creds.provider) {
    case 'Google Drive':
      return testGoogleDrive(creds);
    case 'Dropbox':
      return testDropbox(creds);
    case 'OneDrive':
      return testOneDrive(creds);
    case 'MEGA Drive':
      return testMega(creds);
    case 'Nextcloud':
      return testNextcloud(creds);
  }
}

async function syncWith(creds: ProviderCredentials): Promise<ProviderSyncResult> {
  switch (creds.provider) {
    case 'Google Drive':
      return syncGoogleDrive(creds);
    case 'Dropbox':
      return syncDropbox(creds);
    case 'OneDrive':
      return syncOneDrive(creds);
    case 'MEGA Drive':
      return syncMega(creds);
    case 'Nextcloud':
      return syncNextcloud(creds);
  }
}

export const cloudService = {
  hasCredentials(accountId: CloudProviderId): boolean {
    return credentialStore.has(accountId);
  },

  getCredentials(accountId: CloudProviderId): ProviderCredentials | null {
    return credentialStore.get(accountId);
  },

  async testConnection(creds: ProviderCredentials): Promise<ProviderAccountInfo> {
    return testWith(creds);
  },

  async connectAndSync(input: Omit<ProviderCredentials, 'updatedAt' | 'accountId'> & {
    accountId?: CloudProviderId;
  }): Promise<{
    accountId: CloudProviderId;
    info: ProviderAccountInfo;
    library: MappedCloudLibrary;
    note?: string;
  }> {
    const accountId = input.accountId || accountIdForProvider(input.provider);
    const saved = credentialStore.get(accountId);
    const sameProvider = saved?.provider === input.provider ? saved : null;
    const accessToken = input.accessToken?.trim() || undefined;
    const password = input.password?.trim() || undefined;
    const creds: ProviderCredentials = {
      accountId,
      provider: input.provider,
      accessToken,
      username: input.username,
      password,
      // A blank secret keeps the stored one (including OAuth tokens that never reach the webview).
      authKind: accessToken || password ? undefined : sameProvider?.authKind,
      hasSecret: sameProvider?.hasSecret,
      endpoint: input.endpoint || defaultEndpoint(input.provider),
      updatedAt: new Date().toISOString(),
    };

    const result = await syncWith(creds);
    await credentialStore.save(creds);
    const library = mapRemoteEntries(accountId, result.entries);

    const note = input.provider === 'MEGA Drive'
      ? 'MEGA login verified. Full encrypted file listing needs the MEGA client SDK.'
      : undefined;

    return { accountId, info: result.account, library, note };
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
    note?: string;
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
    const note = creds.provider === 'MEGA Drive'
      ? 'MEGA login verified. Full encrypted file listing needs the MEGA client SDK.'
      : undefined;
    return { info: result.account, library, note };
  },

  async disconnect(accountId: CloudProviderId): Promise<void> {
    await credentialStore.remove(accountId);
  },

  /** Load credentials from the OS keychain (desktop) or localStorage (browser). */
  async hydrateCredentials(): Promise<void> {
    await credentialStore.hydrate();
  },

  providerKinds(): CloudProviderKind[] {
    return ['Google Drive', 'Dropbox', 'OneDrive', 'MEGA Drive', 'Nextcloud'];
  },
};
