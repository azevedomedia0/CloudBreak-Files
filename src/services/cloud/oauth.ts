import { invoke, isTauri } from '@tauri-apps/api/core';
import { CloudProviderKind } from './types';

export interface OAuthProviderStatus {
  provider: CloudProviderKind;
  /** A client ID is configured for this provider (env, `cloud_oauth.json` or build time). */
  configured: boolean;
  /** Environment variable that sets the client ID. */
  envVar: string;
  /** The redirect URI to register with the provider. */
  redirectUriExample: string;
}

export const OAUTH_PROVIDERS: readonly CloudProviderKind[] = ['Google Drive', 'Dropbox', 'OneDrive'];

export function supportsOAuth(provider: string): provider is 'Google Drive' | 'Dropbox' | 'OneDrive' {
  return (OAUTH_PROVIDERS as readonly string[]).includes(provider);
}

function message(err: unknown): string {
  return typeof err === 'string' ? err : err instanceof Error ? err.message : 'Sign-in failed';
}

/** Browser sign-in (authorization code + PKCE, loopback redirect). Runs entirely in Rust on desktop. */
export const cloudOAuth = {
  available(): boolean {
    return isTauri();
  },

  async providers(): Promise<OAuthProviderStatus[]> {
    if (!isTauri()) return [];
    try {
      return await invoke<OAuthProviderStatus[]>('cloud_oauth_providers');
    } catch {
      return [];
    }
  },

  /** Opens the system browser and resolves once the tokens are in the keychain. */
  async connect(provider: CloudProviderKind): Promise<{ accountId: string; provider: string }> {
    if (!isTauri()) throw new Error('Browser sign-in needs the desktop app. Paste an access token instead.');
    try {
      return await invoke<{ accountId: string; provider: string }>('cloud_oauth_connect', { provider });
    } catch (err) {
      throw new Error(message(err));
    }
  },

  async cancel(): Promise<void> {
    if (!isTauri()) return;
    await invoke('cloud_oauth_cancel').catch(() => undefined);
  },

  /** Save the Google Desktop client so the next sign-in can open Google. The secret stays in the app data folder. */
  async saveClient(provider: CloudProviderKind, clientId: string, clientSecret: string): Promise<void> {
    if (!isTauri()) throw new Error('Google sign-in needs the desktop app.');
    try {
      await invoke('cloud_oauth_save_client', { provider, clientId, clientSecret });
    } catch (err) {
      throw new Error(message(err));
    }
  },
};
