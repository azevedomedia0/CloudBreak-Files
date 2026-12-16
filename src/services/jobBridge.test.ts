import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();
let isDesktop = true;
const handlers: Array<(event: { payload: { jobId: string; percent: number } }) => void> = [];
const unlisten = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invoke(...args),
  isTauri: () => isDesktop,
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (_name: string, handler: (event: { payload: { jobId: string; percent: number } }) => void) => {
    handlers.push(handler);
    return unlisten;
  },
}));

const { CANCELLED_MESSAGE, isCancelled, withJob } = await import('./jobBridge');

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset().mockResolvedValue(true);
  unlisten.mockReset();
  handlers.length = 0;
  isDesktop = true;
});
afterEach(() => vi.useRealTimers());

describe('isCancelled', () => {
  it('recognises the desktop cancel message only', () => {
    expect(isCancelled(new Error(CANCELLED_MESSAGE))).toBe(true);
    expect(isCancelled('Cancelled')).toBe(true);
    expect(isCancelled(new Error('ffmpeg error: boom'))).toBe(false);
    expect(isCancelled(undefined)).toBe(false);
  });
});

describe('withJob', () => {
  it('has nothing to report or cancel in the browser', async () => {
    isDesktop = false;
    expect(await withJob(async id => id)).toBeNull();
  });

  it('forwards progress for its own job id only, then stops listening', async () => {
    const seen: number[] = [];
    await withJob(
      async id => {
        handlers[0]({ payload: { jobId: id as string, percent: 40 } });
        handlers[0]({ payload: { jobId: 'someone-else', percent: 99 } });
      },
      { onProgress: p => seen.push(p) },
    );
    expect(seen).toEqual([40]);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('keeps sending the cancel until the work ends, in case the job had not started yet', async () => {
    const controller = new AbortController();
    let finish!: () => void;
    const done = withJob(
      () => new Promise<void>(resolve => {
        finish = resolve;
      }),
      { signal: controller.signal },
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(450);
    const cancels = invoke.mock.calls.filter(call => call[0] === 'job_cancel');
    expect(cancels.length).toBeGreaterThanOrEqual(3);
    finish();
    await done;
    const before = invoke.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(invoke.mock.calls.length).toBe(before);
  });

  it('refuses to start when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(withJob(async () => 1, { signal: controller.signal })).rejects.toThrow(CANCELLED_MESSAGE);
  });
});
