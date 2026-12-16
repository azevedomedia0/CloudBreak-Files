import { invoke, isTauri } from '@tauri-apps/api/core';

/** The desktop app writes crashes (Rust panics) to a log folder; the browser preview has none. */
export const appLog = {
  available: (): boolean => isTauri(),
  /** Open the log folder in the system file manager. */
  reveal: (): Promise<void> => invoke<void>('reveal_logs'),
};
