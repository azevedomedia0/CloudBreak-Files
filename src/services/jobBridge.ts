import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/** The message the desktop app returns for a job that was cancelled. */
export const CANCELLED_MESSAGE = 'Cancelled';

export function isCancelled(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return message === CANCELLED_MESSAGE;
}

export interface JobOptions {
  /** Percent done, 0 to 100, as the desktop app reports it. */
  onProgress?: (percent: number) => void;
  /** Aborting asks the desktop app to stop the job; the work then rejects with the message "Cancelled". */
  signal?: AbortSignal;
}

/**
 * Run desktop work that supports progress and cancel. `work` gets a job id to pass in its request
 * (null in the browser preview, where there is nothing to report or cancel).
 */
export async function withJob<T>(work: (jobId: string | null) => Promise<T>, options: JobOptions = {}): Promise<T> {
  const { onProgress, signal } = options;
  if (!isTauri()) return work(null);
  if (signal?.aborted) throw new Error(CANCELLED_MESSAGE);

  const jobId = crypto.randomUUID();
  const unlisten = onProgress
    ? await listen<{ jobId: string; percent: number }>('job-progress', event => {
        if (event.payload.jobId === jobId) onProgress(event.payload.percent);
      })
    : null;

  // The cancel can arrive before Rust has registered the job, so keep asking until the work ends.
  let retry: ReturnType<typeof setInterval> | null = null;
  const sendCancel = () => void invoke('job_cancel', { jobId }).catch(() => undefined);
  const onAbort = () => {
    sendCancel();
    retry = setInterval(sendCancel, 200);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    return await work(jobId);
  } finally {
    if (retry) clearInterval(retry);
    signal?.removeEventListener('abort', onAbort);
    unlisten?.();
  }
}
