import { invoke, isTauri } from '@tauri-apps/api/core';
import { CloudHttpRequest, CloudHttpResponse, NeedsReconnectError, ProviderCredentials } from './types';

/** Replaceable in tests so adapters run against canned responses. */
export type CloudTransport = (req: CloudHttpRequest) => Promise<CloudHttpResponse>;

const RECONNECT_PREFIX = 'NEEDS_RECONNECT';

/** Rust reports an unrecoverable sign-in with this prefix; turn it into a typed error. */
export function mapTransportError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith(RECONNECT_PREFIX)) {
    return new NeedsReconnectError(message.replace(/^NEEDS_RECONNECT:\s*/, '') || undefined);
  }
  return err instanceof Error ? err : new Error(message);
}

async function defaultTransport(req: CloudHttpRequest): Promise<CloudHttpResponse> {
  if (isTauri()) {
    try {
      return (await invoke('cloud_http', {
        req: {
          method: req.method,
          url: req.url,
          headers: req.headers ?? {},
          body: req.body ?? null,
          accountId: req.accountId ?? null,
        },
      })) as CloudHttpResponse;
    } catch (err) {
      throw mapTransportError(err);
    }
  }

  const response = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return {
    status: response.status,
    body: await response.text(),
    headers,
  };
}

/**
 * Ask the user, in a native dialog, to allow a self-hosted server (Nextcloud) before it is contacted.
 * The desktop app only sends cloud requests to known provider hosts and servers approved this way.
 * Resolves quietly for hosts that are already approved and always in the browser preview.
 */
export async function ensureCloudHostApproved(url: string): Promise<void> {
  if (!isTauri()) return;
  const allowed = await invoke<boolean>('cloud_approve_host', { url });
  if (!allowed) {
    throw new Error('This server was not approved. CloudBreak Files only connects to servers you allow.');
  }
}

let transport: CloudTransport = defaultTransport;

export function setCloudTransport(next: CloudTransport | null): void {
  transport = next ?? defaultTransport;
}

/**
 * Authentication for a request. A token or password typed in this session travels as a header.
 * Saved accounts send only their id, and Rust attaches (and refreshes) the stored credentials.
 */
export function withAuth(creds: ProviderCredentials, req: CloudHttpRequest): CloudHttpRequest {
  const headers = { ...(req.headers ?? {}) };
  const token = creds.accessToken?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    return { ...req, headers };
  }
  const password = creds.password?.trim();
  const user = creds.username?.trim();
  if (creds.provider === 'Nextcloud' && user && password) {
    headers.Authorization = `Basic ${btoa(`${user}:${password}`)}`;
    return { ...req, headers };
  }
  return { ...req, headers, accountId: creds.accountId };
}

/** Cloud API transport: Tauri proxy when available, otherwise browser fetch. */
export async function cloudRequest(req: CloudHttpRequest): Promise<CloudHttpResponse> {
  const res = await transport(req);
  if (res.status === 401) {
    throw new NeedsReconnectError('The provider rejected the credentials (401). Sign in again.');
  }
  return res;
}

export async function cloudJson<T>(
  req: CloudHttpRequest,
  okStatuses: number[] = [200, 201, 204, 207],
): Promise<T> {
  const res = await cloudRequest(req);
  if (!okStatuses.includes(res.status)) {
    const snippet = res.body.slice(0, 240).replace(/\s+/g, ' ').trim();
    throw new Error(`Cloud API ${res.status}${snippet ? `: ${snippet}` : ''}`);
  }
  if (!res.body) return {} as T;
  return JSON.parse(res.body) as T;
}
