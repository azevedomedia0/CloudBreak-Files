/**
 * Small in-app error log. Entries go to the console and to a bounded in-memory buffer that the
 * error screens expose through "Copy diagnostics". Nothing from here is written to disk or sent anywhere (Rust panics are logged separately by `crash_log.rs`).
 * Never pass file contents, passphrases, tokens or full paths as `context` or `detail`.
 */

export interface LogEntry {
  at: string;
  level: 'error' | 'warn';
  context: string;
  message: string;
  stack?: string;
}

const MAX_ENTRIES = 100;
const entries: LogEntry[] = [];

function describe(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) return { message: error.message || error.name, stack: error.stack };
  if (typeof error === 'string') return { message: error };
  try {
    return { message: JSON.stringify(error) };
  } catch {
    return { message: String(error) };
  }
}

function record(level: LogEntry['level'], context: string, error: unknown, componentStack?: string): void {
  const { message, stack } = describe(error);
  const entry: LogEntry = {
    at: new Date().toISOString(),
    level,
    context,
    message,
    stack: componentStack ? `${stack ?? ''}\nComponent stack:${componentStack}`.trim() : stack,
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.shift();
}

/** Record an error with a short label for where it happened. */
export function logError(context: string, error: unknown, componentStack?: string): void {
  record('error', context, error, componentStack);
  console.error(`[cloudbreak] ${context}:`, error, componentStack ?? '');
}

/** Record something that failed but does not stop the user (for example a best-effort refresh). */
export function logWarn(context: string, error: unknown): void {
  record('warn', context, error);
  console.warn(`[cloudbreak] ${context}:`, error);
}

export function getLogEntries(): readonly LogEntry[] {
  return entries;
}

/** Plain-text report a user can paste into a bug report. */
export function formatDiagnostics(): string {
  const header = [
    'CloudBreak Files diagnostics',
    `Time: ${new Date().toISOString()}`,
    `User agent: ${typeof navigator === 'undefined' ? 'unknown' : navigator.userAgent}`,
    '',
  ];
  const body = entries.length === 0
    ? ['No errors recorded.']
    : entries.map(e => `[${e.at}] ${e.level.toUpperCase()} ${e.context}: ${e.message}${e.stack ? `\n${e.stack}` : ''}`);
  return [...header, ...body].join('\n');
}

let globalHandlersInstalled = false;

/** Log errors that escape React (event handlers, timers, rejected promises). */
export function installGlobalErrorLogging(): void {
  if (globalHandlersInstalled || typeof window === 'undefined') return;
  globalHandlersInstalled = true;
  window.addEventListener('error', event => {
    logError('window.error', event.error ?? event.message);
  });
  window.addEventListener('unhandledrejection', event => {
    logError('unhandledrejection', event.reason);
  });
}

/**
 * `.catch()` handler for best-effort work: logs the failure with context and resolves to `fallback`.
 * Use it where the app can carry on without the result (for example `.catch(logAndFallback('probe server', false))`).
 */
export function logAndFallback<T>(context: string, fallback: T): (error: unknown) => T {
  return error => {
    logWarn(context, error);
    return fallback;
  };
}

export const USER_NOTICE_EVENT = 'cloudbreak:notice';

/**
 * Log the error and show `message` in the app's toast. For failures of something the user just asked
 * for, in components that have no `showToast` prop. `App` listens for the event and shows the toast.
 */
export function reportUserError(context: string, error: unknown, message: string): void {
  logError(context, error);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<string>(USER_NOTICE_EVENT, { detail: message }));
  }
}
