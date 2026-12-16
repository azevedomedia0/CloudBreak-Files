import React from 'react';

export interface TaskProgressInfo {
  label: string;
  /** 0 to 100, or null while the amount of work is not known. */
  percent: number | null;
  onCancel?: () => void;
}

/** A small card for work that runs in the background (a large encryption), with a Cancel button. */
export const TaskProgress: React.FC<{ task: TaskProgressInfo | null }> = ({ task }) => {
  if (!task) return null;
  const percent = task.percent == null ? null : Math.round(Math.min(100, Math.max(0, task.percent)));
  return (
    <div className="fixed bottom-6 left-6 z-[90] w-72 rounded-2xl macos-glass-card shadow-2xl border border-cyan-400/30 p-3 space-y-2">
      <div className="flex items-center justify-between gap-2 text-xs text-cyan-100">
        <span className="truncate font-medium">{task.label}</span>
        {percent != null && <span className="font-mono tabular-nums shrink-0">{percent}%</span>}
      </div>
      <progress
        className="w-full h-1.5 [&::-webkit-progress-bar]:bg-white/10 [&::-webkit-progress-value]:bg-cyan-400 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-value]:rounded-full"
        aria-label={task.label}
        max={100}
        value={percent ?? undefined}
      />
      {task.onCancel && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={task.onCancel}
            className="px-2.5 py-1 rounded-lg bg-white/8 text-neutral-200 text-[11px] hover:bg-white/14"
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
};
