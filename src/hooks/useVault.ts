import { useEffect, useState } from 'react';
import { rustBridge } from '../services/rustBridge';
import type { AppPreferences } from '../utils/appPreferences';
import { wasAsleep } from '../utils/autoLock';
import { logError } from '../utils/logger';

/** Change passphrase, show the recovery key, recover. Each throws a readable Error on failure. */
export interface VaultActions {
  changePassphrase: (oldPassphrase: string, newPassphrase: string) => Promise<void>;
  showRecoveryKey: (passphrase: string) => Promise<string>;
  recoverVault: (recoveryKey: string, newPassphrase: string) => Promise<void>;
}

/** Vault lock state, with auto-lock after the idle timeout from preferences. */
export function useVault(appPreferences: AppPreferences, showToast: (message: string) => void) {
  const [isVaultUnlocked, setIsVaultUnlocked] = useState<boolean>(false);
  /** Set when an unlock just created a vault, so the recovery key is shown once. */
  const [pendingRecoveryKey, setPendingRecoveryKey] = useState<string | null>(null);
  /** When the idle timer will lock the vault (ms since epoch); null when unlocked with auto-lock off, or locked. */
  const [autoLockAt, setAutoLockAt] = useState<number | null>(null);

  const handleToggleVaultLock = async (unlocked: boolean, passphrase?: string) => {
    try {
      if (unlocked) {
        const outcome = await rustBridge.unlockVault(passphrase ?? '');
        if (outcome?.created && outcome.recoveryKey) setPendingRecoveryKey(outcome.recoveryKey);
      } else {
        await rustBridge.lockVault();
      }
      setIsVaultUnlocked(unlocked);
      if (appPreferences.securityAlerts) {
        showToast(unlocked ? 'Vault Decrypted' : 'Vault Locked & Encrypted');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const vaultActions: VaultActions = {
    changePassphrase: async (oldPassphrase, newPassphrase) => {
      await rustBridge.changeVaultPassphrase(oldPassphrase, newPassphrase);
      showToast('Vault passphrase changed. Your encrypted files are unchanged.');
    },
    showRecoveryKey: passphrase => rustBridge.getRecoveryKey(passphrase),
    recoverVault: async (recoveryKey, newPassphrase) => {
      await rustBridge.recoverVault(recoveryKey, newPassphrase);
      setIsVaultUnlocked(true);
      showToast('Vault recovered and unlocked with your new passphrase');
    },
  };


  // Auto-lock vault after idle timeout
  useEffect(() => {
    if (!isVaultUnlocked || appPreferences.autoLockMinutes <= 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ms = appPreferences.autoLockMinutes * 60 * 1000;
    let shownAt = 0;
    const arm = () => {
      if (timer) clearTimeout(timer);
      const now = Date.now();
      // Pointer moves arrive constantly; the countdown only needs a fresh deadline about once a second.
      if (now - shownAt > 1000) {
        shownAt = now;
        setAutoLockAt(now + ms);
      }
      timer = setTimeout(() => {
        void (async () => {
          try {
            await rustBridge.lockVault();
            setIsVaultUnlocked(false);
            if (appPreferences.securityAlerts) {
              showToast('Vault auto-locked after idle timeout');
            }
          } catch (err) {
            logError('vault auto-lock', err);
            showToast(`Could not auto-lock the vault: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
      }, ms);
    };
    const events: Array<keyof WindowEventMap> = ['pointerdown', 'keydown', 'mousemove', 'wheel'];
    arm();
    for (const ev of events) window.addEventListener(ev, arm, { passive: true });
    return () => {
      if (timer) clearTimeout(timer);
      setAutoLockAt(null);
      for (const ev of events) window.removeEventListener(ev, arm);
    };
  }, [isVaultUnlocked, appPreferences.autoLockMinutes, appPreferences.securityAlerts, showToast]);

  // Optional: lock as soon as the window is hidden or the computer wakes from sleep.
  useEffect(() => {
    if (!isVaultUnlocked || !appPreferences.lockOnHide) return;
    const lockNow = (why: string) => {
      void (async () => {
        try {
          await rustBridge.lockVault();
          setIsVaultUnlocked(false);
          if (appPreferences.securityAlerts) showToast(`Vault locked (${why})`);
        } catch (err) {
          logError('vault lock on hide', err);
          showToast(`Could not lock the vault: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') lockNow('app hidden');
    };
    const TICK_MS = 5000;
    let last = Date.now();
    const clock = setInterval(() => {
      const now = Date.now();
      const slept = wasAsleep(last, now, TICK_MS);
      last = now;
      if (slept) lockNow('after sleep');
    }, TICK_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(clock);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isVaultUnlocked, appPreferences.lockOnHide, appPreferences.securityAlerts, showToast]);

  return {
    isVaultUnlocked,
    autoLockAt,
    handleToggleVaultLock,
    vaultActions,
    pendingRecoveryKey,
    dismissRecoveryKey: () => setPendingRecoveryKey(null),
  };
}
