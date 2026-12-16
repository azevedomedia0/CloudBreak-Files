import React from 'react';
import { Sparkles } from '@/src/icons';

/**
 * The live region stays mounted so screen readers announce each new message as it appears.
 * Pass `null` for no message.
 */
export const Toast: React.FC<{ message: string | null }> = ({ message }) => (
  <div role="status" aria-live="polite" aria-atomic="true" className="fixed bottom-6 right-6 z-[90] pointer-events-none">
    {message && (
      <div className="flex items-center gap-2.5 px-4 py-2.5 rounded-2xl macos-glass-card shadow-2xl text-xs font-medium text-cyan-200 border border-cyan-400/30">
        <Sparkles className="w-4 h-4 text-cyan-400 shrink-0" aria-hidden />
        <span>{message}</span>
      </div>
    )}
  </div>
);
