/**
 * macOS Full Disk Access helpers (desktop app).
 * FDA cannot be granted via a dialog — System Settings must be opened.
 */

import { invoke, isTauri } from '@tauri-apps/api/core';
import { logWarn } from '../utils/logger';

export async function fullDiskAccessGranted(): Promise<boolean> {
  if (!isTauri()) return true;
  try {
    return await invoke<boolean>('macos_full_disk_access_status');
  } catch (err) {
    // Older build without the command: assume granted so the reminder does not nag.
    logWarn('full disk access status', err);
    return true;
  }
}

/** Opens System Settings → Full Disk Access when not granted. Returns true if already granted. */
export async function requestFullDiskAccess(): Promise<boolean> {
  if (!isTauri()) return true;
  return invoke<boolean>('macos_request_full_disk_access');
}
