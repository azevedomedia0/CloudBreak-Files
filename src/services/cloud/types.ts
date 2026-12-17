import { CloudProviderId, FileCategory, RemoteRef } from '../../types';

export type { RemoteRef };

export type CloudProviderKind =
  | 'Google Drive'
  | 'Dropbox'
  | 'OneDrive'
  | 'MEGA Drive'
  | 'Nextcloud';

/**
 * Providers CloudBreak can list their name for but cannot connect to. MEGA's login and file crypto
 * need the MEGA client SDK, which is not integrated (see docs/cloud-accounts.md).
 */
export const UNSUPPORTED_PROVIDERS: readonly CloudProviderKind[] = ['MEGA Drive'];

export function isProviderSupported(provider: CloudProviderKind): boolean {
  return !UNSUPPORTED_PROVIDERS.includes(provider);
}

/** How an account signs in. `oauth` accounts keep their tokens in the OS keychain; the webview never sees them. */
export type CloudAuthKind = 'oauth' | 'token' | 'password';

export interface ProviderCredentials {
  accountId: CloudProviderId;
  provider: CloudProviderKind;
  authKind?: CloudAuthKind;
  /**
   * Bearer token pasted by the user (Drive, Dropbox, OneDrive). Only present while it is being
   * entered; saved accounts come back from the keychain without secrets (`hasSecret`).
   */
  accessToken?: string;
  /** True when the keychain holds a token or password for this account. */
  hasSecret?: boolean;
  /** Refreshing the saved sign-in failed for good; the user must sign in again. */
  needsReconnect?: boolean;
  /** Nextcloud / MEGA username or email. */
  username?: string;
  /** Nextcloud app password or MEGA password. */
  password?: string;
  /** Base API or WebDAV endpoint. */
  endpoint?: string;
  updatedAt: string;
}

export interface RemoteEntry {
  id: string;
  /** The provider's own id (Drive file id, Dropbox id, OneDrive item id, or the WebDAV path). */
  remoteId?: string;
  name: string;
  path: string;
  isFolder: boolean;
  sizeBytes: number;
  mimeType: string;
  updatedAt: string;
  downloadUrl?: string;
  thumbnailUrl?: string;
}

export interface ProviderAccountInfo {
  email: string;
  displayName?: string;
  usedBytes: number;
  totalBytes: number;
}

export interface ProviderSyncResult {
  account: ProviderAccountInfo;
  entries: RemoteEntry[];
}

export interface CloudHttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** Attach this saved account's credentials in Rust (OAuth tokens are refreshed there). */
  accountId?: string;
}

export interface CloudHttpResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
}

export function guessCategory(mimeType: string, name: string): FileCategory {
  const mime = mimeType.toLowerCase();
  const lower = name.toLowerCase();
  if (mime.startsWith('image/') || /\.(jpe?g|png|gif|webp|heic|heif|avif|tiff?|raw|dng|cr2|nef|arw)$/i.test(lower)) return 'photo';
  if (mime.startsWith('video/') || /\.(mp4|mov|mkv|webm|avi)$/i.test(lower)) return 'video';
  if (mime.startsWith('audio/') || /\.(mp3|wav|flac|aac|m4a|aiff)$/i.test(lower)) return 'audio';
  if (
    mime.includes('pdf')
    || mime.includes('document')
    || mime.includes('sheet')
    || mime.includes('presentation')
    || mime.includes('text')
    || /\.(pdf|docx?|txt|md|rtf|pages|odt|xlsx?|pptx?|numbers|key|csf)$/i.test(lower)
  ) {
    return 'document';
  }
  return 'archive';
}

/** Canonical account slot for each provider in the sidebar. */
export function accountIdForProvider(provider: CloudProviderKind): CloudProviderId {
  switch (provider) {
    case 'Google Drive':
      return 'gdrive';
    case 'Dropbox':
      return 'dropbox';
    case 'OneDrive':
      return 's3';
    case 'MEGA Drive':
      return 'cloudflare_r2';
    case 'Nextcloud':
      return 'nextcloud';
  }
}

export function defaultEndpoint(provider: CloudProviderKind): string {
  switch (provider) {
    case 'Google Drive':
      return 'https://www.googleapis.com/drive/v3';
    case 'Dropbox':
      return 'https://api.dropboxapi.com/2';
    case 'OneDrive':
      return 'https://graph.microsoft.com/v1.0';
    case 'MEGA Drive':
      return 'https://g.api.mega.co.nz';
    case 'Nextcloud':
      return 'https://cloud.example.org/remote.php/dav/files/USERNAME';
  }
}

/** Thrown when the saved sign-in can no longer be used and the user has to sign in again. */
export class NeedsReconnectError extends Error {
  constructor(message = 'Sign-in expired. Reconnect this account.') {
    super(message);
    this.name = 'NeedsReconnectError';
  }
}

export function isNeedsReconnect(err: unknown): err is NeedsReconnectError {
  return err instanceof NeedsReconnectError;
}

/** The bytes of a file to upload, read a slice at a time so large files never sit in memory whole. */
export interface UploadSource {
  name: string;
  size: number;
  mimeType: string;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export function blobSource(blob: Blob, name: string, mimeType = blob.type || 'application/octet-stream'): UploadSource {
  return {
    name,
    size: blob.size,
    mimeType,
    async read(offset, length) {
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
  };
}

export interface TransferContext {
  /** Identifies the transfer for progress events and cancellation. */
  transferId: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export interface DownloadedFile {
  /** File in the app's temp media folder. */
  path: string;
  fileName: string;
  sizeBytes: number;
}

/** What every provider can do with files. `parent` is null for the account root. */
export interface CloudAdapter {
  upload(creds: ProviderCredentials, parent: RemoteRef | null, source: UploadSource, ctx: TransferContext): Promise<RemoteEntry>;
  download(creds: ProviderCredentials, file: RemoteRef & { name: string }, ctx: TransferContext): Promise<DownloadedFile>;
  createFolder(creds: ProviderCredentials, parent: RemoteRef | null, name: string): Promise<RemoteEntry>;
  rename(creds: ProviderCredentials, target: RemoteRef & { isFolder: boolean }, newName: string): Promise<RemoteEntry>;
  /** Moves to the provider's trash or recycle bin where it has one. */
  remove(creds: ProviderCredentials, target: RemoteRef & { isFolder: boolean }): Promise<void>;
}

export class TransferCancelledError extends Error {
  constructor() {
    super('Transfer cancelled');
    this.name = 'TransferCancelledError';
  }
}
