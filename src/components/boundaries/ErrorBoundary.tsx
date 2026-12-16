import React from 'react';
import { resetFailedLazyLoads } from '../../utils/lazyNamed';
import { appLog } from '../../services/appLogBridge';
import { formatDiagnostics, logError } from '../../utils/logger';

export type BoundaryVariant = 'app' | 'modal' | 'panel';

interface ErrorBoundaryProps {
  /** Human name of what is wrapped, shown to the user and written to the log ("Photo editor"). */
  name: string;
  variant?: BoundaryVariant;
  /** Offered as "Close" in the fallback so a broken panel can be dismissed. */
  onClose?: () => void;
  /** When any of these change the boundary clears its error (for example the open file's id). */
  resetKeys?: readonly unknown[];
  /** Layout classes for the `panel` fallback wrapper (defaults to filling the space the panel had). */
  panelClassName?: string;
  /** Called once each time the boundary catches an error. */
  onError?: () => void;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
  copied: boolean;
}

function isChunkLoadError(error: Error): boolean {
  return /dynamically imported module|Importing a module script failed|Loading chunk|ChunkLoadError/i.test(
    `${error.name} ${error.message}`,
  );
}

function sameKeys(a: readonly unknown[] = [], b: readonly unknown[] = []): boolean {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, copied: false };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)), copied: false };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    logError(`ErrorBoundary:${this.props.name}`, error, info.componentStack ?? undefined);
    this.props.onError?.();
  }

  componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.error && !sameKeys(prev.resetKeys, this.props.resetKeys)) {
      resetFailedLazyLoads();
      this.setState({ error: null, copied: false });
    }
  }

  private retry = () => {
    resetFailedLazyLoads();
    this.setState({ error: null, copied: false });
  };

  private copyDiagnostics = () => {
    void navigator.clipboard?.writeText(formatDiagnostics()).then(
      () => this.setState({ copied: true }),
      error => logError('copy diagnostics', error),
    );
  };

  render(): React.ReactNode {
    const { error, copied } = this.state;
    if (!error) return this.props.children;

    const { name, variant = 'panel', onClose, panelClassName } = this.props;
    const chunkFailure = isChunkLoadError(error);
    const title = chunkFailure ? `${name} could not load` : `${name} ran into a problem`;
    const hint = chunkFailure
      ? 'Part of the app failed to load. Reloading CloudBreak Files usually fixes this.'
      : 'You can try again, or close this and carry on. The rest of the app is still running.';

    const card = (
      <div
        role="alert"
        className="max-w-md w-full rounded-2xl border border-red-400/30 bg-neutral-900/95 p-5 text-sm text-neutral-200 shadow-2xl"
      >
        <h2 className="text-base font-semibold text-red-200">{title}</h2>
        <p className="mt-1.5 text-xs leading-relaxed text-neutral-400">{hint}</p>
        <p className="mt-2 rounded-lg bg-black/30 px-2.5 py-1.5 font-mono text-[11px] text-neutral-400 break-words">
          {error.message || error.name}
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          {variant !== 'app' && (
            <button
              type="button"
              onClick={this.retry}
              className="px-3 py-1.5 rounded-lg bg-sky-500/20 text-sky-100 text-xs font-medium hover:bg-sky-500/30"
            >
              Try again
            </button>
          )}
          {(chunkFailure || variant === 'app') && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-3 py-1.5 rounded-lg bg-sky-500/20 text-sky-100 text-xs font-medium hover:bg-sky-500/30"
            >
              Reload app
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg bg-white/8 text-neutral-200 text-xs font-medium hover:bg-white/12"
            >
              Close
            </button>
          )}
          <button
            type="button"
            onClick={this.copyDiagnostics}
            className="px-3 py-1.5 rounded-lg bg-white/5 text-neutral-400 text-xs hover:bg-white/10"
          >
            {copied ? 'Copied' : 'Copy diagnostics'}
          </button>
          {appLog.available() && (
            <button
              type="button"
              onClick={() => void appLog.reveal().catch(err => logError('Reveal logs', err))}
              className="px-3 py-1.5 rounded-lg bg-white/5 text-neutral-400 text-xs hover:bg-white/10"
            >
              Reveal logs
            </button>
          )}
        </div>
      </div>
    );

    if (variant === 'app') {
      return <div className="fixed inset-0 z-[100] flex items-center justify-center bg-neutral-950 p-6">{card}</div>;
    }
    if (variant === 'modal') {
      return <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-6">{card}</div>;
    }
    return (
      <div className={panelClassName ?? 'flex flex-1 items-center justify-center p-6 min-w-0'}>{card}</div>
    );
  }
}
