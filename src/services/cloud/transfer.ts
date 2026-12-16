import { invoke, isTauri } from '@tauri-apps/api/core';
import { mapTransportError, withAuth } from './http';
import {
  CloudHttpRequest,
  CloudHttpResponse,
  DownloadedFile,
  NeedsReconnectError,
  ProviderCredentials,
  TransferCancelledError,
  TransferContext,
  UploadSource,
} from './types';

/**
 * Upload chunk size. A multiple of both 256 KiB (Google Drive) and 320 KiB (OneDrive), which is what
 * those resumable-upload protocols require for every chunk but the last.
 */
export const UPLOAD_CHUNK_BYTES = 15 * 256 * 1024;
/** WebDAV has no alignment rule, so use fewer, larger requests. */
export const WEBDAV_CHUNK_BYTES = 8 * 1024 * 1024;

export interface DownloadRequest extends CloudHttpRequest {
  transferId: string;
  fileName: string;
}

export interface DownloadResponse {
  status: number;
  path: string | null;
  sizeBytes: number;
  headers: Record<string, string>;
  errorBody: string;
}

export type ChunkTransport = (req: CloudHttpRequest, chunk: Uint8Array) => Promise<CloudHttpResponse>;
export type DownloadTransport = (
  req: DownloadRequest,
  onProgress?: (done: number, total: number | null) => void,
) => Promise<DownloadResponse>;

const tauriChunk: ChunkTransport = async (req, chunk) => {
  const meta = {
    method: req.method,
    url: req.url,
    headers: req.headers ?? {},
    accountId: req.accountId ?? null,
  };
  try {
    return (await invoke('cloud_http_chunk', chunk, {
      headers: { 'x-cb-meta': encodeURIComponent(JSON.stringify(meta)) },
    })) as CloudHttpResponse;
  } catch (err) {
    throw mapTransportError(err);
  }
};

const browserChunk: ChunkTransport = async (req, chunk) => {
  const response = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: chunk.byteLength ? (chunk as unknown as BodyInit) : undefined,
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return { status: response.status, body: await response.text(), headers };
};

const tauriDownload: DownloadTransport = async (req, onProgress) => {
  const { listen } = await import('@tauri-apps/api/event');
  const unlisten = await listen<{ transferId: string; done: number; total: number | null }>(
    'cloud-transfer-progress',
    event => {
      if (event.payload.transferId === req.transferId) onProgress?.(event.payload.done, event.payload.total);
    },
  );
  try {
    return (await invoke('cloud_http_download', {
      req: {
        method: req.method,
        url: req.url,
        headers: req.headers ?? {},
        body: req.body ?? null,
        accountId: req.accountId ?? null,
        transferId: req.transferId,
        fileName: req.fileName,
      },
    })) as DownloadResponse;
  } catch (err) {
    throw mapTransportError(err);
  } finally {
    unlisten();
  }
};

const browserDownload: DownloadTransport = async () => {
  throw new Error('Downloading from a cloud account needs the desktop app.');
};

let chunkTransport: ChunkTransport | null = null;
let downloadTransport: DownloadTransport | null = null;

/** Tests replace the byte transports so adapters can run against canned responses. */
export function setTransferTransports(next: { chunk?: ChunkTransport | null; download?: DownloadTransport | null }): void {
  if ('chunk' in next) chunkTransport = next.chunk ?? null;
  if ('download' in next) downloadTransport = next.download ?? null;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TransferCancelledError();
}

/** Send one binary body (an upload chunk, or a whole small file). */
export async function cloudSendBytes(
  creds: ProviderCredentials | null,
  req: CloudHttpRequest,
  bytes: Uint8Array,
): Promise<CloudHttpResponse> {
  const authed = creds ? withAuth(creds, req) : req;
  const send = chunkTransport ?? (isTauri() ? tauriChunk : browserChunk);
  const res = await send(authed, bytes);
  if (res.status === 401) throw new NeedsReconnectError('The provider rejected the credentials (401). Sign in again.');
  return res;
}

/** Look up a response header regardless of case. */
export function header(res: CloudHttpResponse, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(res.headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/**
 * Send `source` in `chunkBytes` pieces through `sendChunk`, reporting progress and honouring
 * cancellation. Transient failures (thrown errors and 5xx/429) retry the same chunk.
 */
export async function uploadInChunks(
  source: UploadSource,
  ctx: TransferContext,
  chunkBytes: number,
  sendChunk: (bytes: Uint8Array, start: number, end: number, index: number) => Promise<CloudHttpResponse>,
  options: { retries?: number; retryDelayMs?: number; accept?: (status: number) => boolean } = {},
): Promise<CloudHttpResponse | null> {
  const retries = options.retries ?? 3;
  const delay = options.retryDelayMs ?? 800;
  let offset = 0;
  let index = 0;
  let last: CloudHttpResponse | null = null;
  ctx.onProgress?.(0, source.size);
  do {
    throwIfAborted(ctx.signal);
    const length = Math.min(chunkBytes, source.size - offset);
    const bytes = length > 0 ? await source.read(offset, length) : new Uint8Array(0);
    let attempt = 0;
    for (;;) {
      try {
        last = await sendChunk(bytes, offset, offset + length, index);
        if ((last.status >= 500 || last.status === 429) && attempt < retries) throw new Error(`Provider returned ${last.status}`);
        break;
      } catch (err) {
        if (err instanceof NeedsReconnectError || err instanceof TransferCancelledError || attempt >= retries) throw err;
        attempt += 1;
        throwIfAborted(ctx.signal);
        await new Promise(resolve => setTimeout(resolve, delay * attempt));
      }
    }
    if (options.accept && last && !options.accept(last.status)) {
      const snippet = last.body.slice(0, 160).replace(/\s+/g, ' ').trim();
      throw new Error(`The provider rejected the upload (${last.status})${snippet ? `: ${snippet}` : ''}`);
    }
    offset += length;
    index += 1;
    ctx.onProgress?.(offset, source.size);
  } while (offset < source.size);
  return last;
}

/** Download to the app's temp media folder, streaming through Rust. */
export async function cloudDownloadToTemp(
  creds: ProviderCredentials,
  req: CloudHttpRequest,
  fileName: string,
  ctx: TransferContext,
  okStatuses: number[] = [200],
): Promise<DownloadedFile> {
  throwIfAborted(ctx.signal);
  const run = downloadTransport ?? (isTauri() ? tauriDownload : browserDownload);
  const onAbort = () => {
    if (isTauri() && !downloadTransport) void invoke('cloud_transfer_cancel', { transferId: ctx.transferId }).catch(() => undefined);
  };
  ctx.signal?.addEventListener('abort', onAbort);
  try {
    const result = await run(
      { ...withAuth(creds, req), transferId: ctx.transferId, fileName },
      (done, total) => ctx.onProgress?.(done, total ?? done),
    );
    if (result.status === 401) throw new NeedsReconnectError('The provider rejected the credentials (401). Sign in again.');
    if (!okStatuses.includes(result.status) || !result.path) {
      const snippet = result.errorBody.slice(0, 200).replace(/\s+/g, ' ').trim();
      throw new Error(`Download failed (${result.status})${snippet ? `: ${snippet}` : ''}`);
    }
    return { path: result.path, fileName, sizeBytes: result.sizeBytes };
  } catch (err) {
    if (ctx.signal?.aborted) throw new TransferCancelledError();
    throw err;
  } finally {
    ctx.signal?.removeEventListener('abort', onAbort);
  }
}
