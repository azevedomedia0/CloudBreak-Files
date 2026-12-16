import { useEffect, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { getFfmpegStatus } from '../services/mediaBridge';
import {
  checkForAppUpdate,
  currentAppVersion,
  downloadAndInstallUpdate,
  updaterAvailable,
} from '../services/updaterBridge';
import { whenIdle } from '../utils/deferWork';
import { desktopScanReady } from '../utils/startupGate';
import { logWarn } from '../utils/logger';

/**
 * Desktop startup notices (missing ffmpeg, Full Disk Access reminder, launch update check) and the
 * manual "Check for updates" action. Everything waits for idle time and the first local scan.
 */
export function useStartupChecks(showToast: (message: string) => void) {
  const [updateChecking, setUpdateChecking] = useState(false);
  const [appVersion, setAppVersion] = useState<string | null>(null);

  // One-time notice when the desktop app has no ffmpeg (dev builds / incomplete release).
  useEffect(() => {
    if (!isTauri()) return;
    const key = 'cloudbreak.ffmpegMissingDismissed';
    try {
      if (localStorage.getItem(key) === '1') return;
    } catch { /* private mode */ }
    let cancelled = false;
    const cancelIdle = whenIdle(() => {
      void desktopScanReady.then(() => getFfmpegStatus()).then(status => {
        if (cancelled || status.available) return;
        showToast(status.installHint || 'ffmpeg is required for video trim and convert.');
        try {
          localStorage.setItem(key, '1');
        } catch { /* storage unavailable (private mode): the notice may show again next launch */ }
      });
    }, 2500);
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [showToast]);

  // Remind when Full Disk Access is still off (native side opens Settings once on first launch).
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    const key = 'cloudbreak.fdaReminderDismissed';
    const cancelIdle = whenIdle(() => {
      void (async () => {
        try {
          await desktopScanReady;
          if (localStorage.getItem(key) === '1') return;
          const { fullDiskAccessGranted } = await import('../services/permissionsBridge');
          const granted = await fullDiskAccessGranted();
          if (cancelled || granted) return;
          showToast('Turn on CloudBreak Files under System Settings → Privacy & Security → Full Disk Access');
          try {
            localStorage.setItem(key, '1');
          } catch { /* storage unavailable (private mode): the reminder may show again next launch */ }
        } catch (err) {
          // Browser or older build without the command; not worth a toast.
          logWarn('full disk access reminder', err);
        }
      })();
    }, 3000);
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [showToast]);

  // Resolve installed version + quiet launch check for a newer signed release.
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void currentAppVersion().then(v => {
      if (!cancelled) setAppVersion(v);
    });
    const key = 'cloudbreak.updatePromptDismissed';
    const cancelIdle = whenIdle(() => {
      void (async () => {
        try {
          await desktopScanReady;
          if (!(await updaterAvailable())) return;
          const result = await checkForAppUpdate();
          if (cancelled || !result.available) return;
          const dismissed = (() => {
            try {
              return localStorage.getItem(key);
            } catch {
              return null;
            }
          })();
          if (dismissed === result.version) return;
          showToast(`Update ${result.version} is available — open Profile → Preferences to install`);
          try {
            localStorage.setItem(key, result.version);
          } catch { /* storage unavailable (private mode): the prompt may show again next launch */ }
        } catch (err) {
          // Offline / private repo / no latest.json yet. The launch check stays quiet; the manual check reports errors.
          logWarn('launch update check', err);
        }
      })();
    }, 5000);
    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [showToast]);

  const handleCheckForUpdates = async () => {
    if (!isTauri()) {
      showToast('Updates are available in the desktop app');
      return;
    }
    setUpdateChecking(true);
    try {
      const result = await checkForAppUpdate();
      if (!result.available) {
        showToast(`You’re on the latest version (${result.currentVersion})`);
        return;
      }
      const note = result.notes ? ` — ${result.notes.slice(0, 80)}` : '';
      showToast(`Downloading update ${result.version}${note}…`);
      await downloadAndInstallUpdate(result.update);
      // relaunch is called inside downloadAndInstallUpdate
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdateChecking(false);
    }
  };

  return { updateChecking, appVersion, handleCheckForUpdates };
}
