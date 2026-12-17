import React, { useSyncExternalStore } from 'react';
import { AlertCircle, CheckCircle2, Download, Loader2, UploadCloud, X } from '@/src/icons';
import { transferStore, TransferJob } from '../../services/cloud';
import { formatBytes } from '../../utils/format';

function percent(job: TransferJob): number {
  if (job.status === 'done') return 100;
  if (!job.total) return 0;
  return Math.min(100, Math.round((job.done / job.total) * 100));
}

const Row: React.FC<{ job: TransferJob }> = ({ job }) => {
  const running = job.status === 'running';
  const pct = percent(job);
  const Icon = job.kind === 'upload' ? UploadCloud : Download;
  return (
    <div className="flex items-start gap-2.5 px-3 py-2" data-testid="transfer-row">
      <div className="mt-0.5 text-cyan-300 shrink-0">
        {running
          ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
          : job.status === 'done'
            ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
            : job.status === 'error'
              ? <AlertCircle className="w-3.5 h-3.5 text-rose-400" />
              : <Icon className="w-3.5 h-3.5 text-neutral-400" />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-100">
          <span className="truncate">{job.kind === 'upload' ? 'Uploading' : 'Downloading'} {job.name}</span>
          <span className="font-mono text-neutral-400 shrink-0">
            {job.status === 'cancelled' ? 'Cancelled' : job.status === 'error' ? 'Failed' : `${pct}%`}
          </span>
        </div>
        {(running || job.status === 'done') && (
          <div className="mt-1.5 h-1 rounded-full bg-white/10 overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
            <div className="h-full bg-cyan-400 transition-all duration-150" style={{ width: `${pct}%` }} />
          </div>
        )}
        <div className="mt-1 text-[10px] text-neutral-500 truncate">
          {job.status === 'error'
            ? job.error
            : job.total ? `${formatBytes(job.done)} of ${formatBytes(job.total)}` : formatBytes(job.done)}
        </div>
      </div>
      <button
        type="button"
        onClick={() => (running ? transferStore.cancel(job.id) : transferStore.dismiss(job.id))}
        className="p-1 rounded text-neutral-400 hover:text-white hover:bg-white/10 shrink-0"
        title={running ? 'Cancel' : 'Dismiss'}
        aria-label={running ? `Cancel ${job.name}` : `Dismiss ${job.name}`}
      >
        <X className="w-3 h-3" />
      </button>
    </div>
  );
};

/** Progress for cloud uploads and downloads. Hidden when nothing is running or recently finished. */
export const TransferTray: React.FC = () => {
  const jobs = useSyncExternalStore(transferStore.subscribe, transferStore.getSnapshot);
  if (!jobs.length) return null;
  const finished = jobs.some(job => job.status !== 'running');
  return (
    <div
      className="fixed bottom-20 right-6 z-50 w-80 max-h-72 overflow-y-auto rounded-2xl macos-glass-card border border-white/10 shadow-2xl divide-y divide-white/5"
      role="status"
      aria-live="polite"
      aria-label="Cloud transfers"
    >
      {jobs.map(job => <Row key={job.id} job={job} />)}
      {finished && (
        <button
          type="button"
          onClick={() => transferStore.clearFinished()}
          className="w-full px-3 py-1.5 text-[10px] text-neutral-400 hover:text-white text-left"
        >
          Clear finished
        </button>
      )}
    </div>
  );
};
