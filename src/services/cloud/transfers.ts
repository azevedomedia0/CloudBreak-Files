import { TransferCancelledError } from './types';

export type TransferKind = 'upload' | 'download';
export type TransferStatus = 'running' | 'done' | 'error' | 'cancelled';

export interface TransferJob {
  id: string;
  kind: TransferKind;
  name: string;
  accountId: string;
  done: number;
  total: number;
  status: TransferStatus;
  error?: string;
}

export interface TransferHandle {
  id: string;
  signal: AbortSignal;
  onProgress: (done: number, total: number) => void;
}

type Listener = () => void;

let jobs: TransferJob[] = [];
const controllers = new Map<string, AbortController>();
const listeners = new Set<Listener>();
let counter = 0;

function emit(): void {
  jobs = [...jobs];
  listeners.forEach(listener => listener());
}

function patch(id: string, change: Partial<TransferJob>): void {
  const index = jobs.findIndex(job => job.id === id);
  if (index < 0) return;
  jobs[index] = { ...jobs[index], ...change };
  emit();
}

/** Progress shown by the transfer tray. Lives outside React so any code can start a transfer. */
export const transferStore = {
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  getSnapshot(): TransferJob[] {
    return jobs;
  },

  cancel(id: string): void {
    controllers.get(id)?.abort();
  },

  dismiss(id: string): void {
    jobs = jobs.filter(job => job.id !== id || job.status === 'running');
    emit();
  },

  clearFinished(): void {
    jobs = jobs.filter(job => job.status === 'running');
    emit();
  },

  /** Run `work` as a tracked transfer. Resolves with its result; rejects if it failed or was cancelled. */
  async run<T>(
    info: { kind: TransferKind; name: string; accountId: string; total?: number },
    work: (handle: TransferHandle) => Promise<T>,
  ): Promise<T> {
    counter += 1;
    const id = `transfer-${Date.now()}-${counter}`;
    const controller = new AbortController();
    controllers.set(id, controller);
    jobs = [...jobs, { id, kind: info.kind, name: info.name, accountId: info.accountId, done: 0, total: info.total ?? 0, status: 'running' }];
    emit();
    try {
      const result = await work({
        id,
        signal: controller.signal,
        onProgress: (done, total) => patch(id, { done, total }),
      });
      const finished = jobs.find(j => j.id === id);
      patch(id, { status: 'done', done: finished?.total || finished?.done || 0 });
      return result;
    } catch (err) {
      if (err instanceof TransferCancelledError || controller.signal.aborted) {
        patch(id, { status: 'cancelled' });
        throw new TransferCancelledError();
      }
      patch(id, { status: 'error', error: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      controllers.delete(id);
    }
  },
};
