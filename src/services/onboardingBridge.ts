import { invoke, isTauri } from '@tauri-apps/api/core';

const BROWSER_FLAG = 'cloudbreak.onboarding.v1';

export interface OnboardingStatus {
  done: boolean;
  hasExistingData: boolean;
}

/** Whether the welcome screen was already finished. The desktop app keeps this next to its data. */
export const onboardingBridge = {
  async status(): Promise<OnboardingStatus> {
    if (isTauri()) return invoke<OnboardingStatus>('onboarding_status');
    return { done: localStorage.getItem(BROWSER_FLAG) === 'done', hasExistingData: false };
  },
  /** Remember it, and (macOS desktop) let the system permission prompts run. */
  async complete(): Promise<void> {
    if (isTauri()) {
      await invoke<void>('onboarding_complete');
      return;
    }
    localStorage.setItem(BROWSER_FLAG, 'done');
  },
  /** Preferences or a profile saved earlier in this web view mean this is not a first run. */
  hasSavedSettings(): boolean {
    return localStorage.getItem('cloudbreak.preferences.v1') !== null || localStorage.getItem('cloudbreak.profile.v1') !== null;
  },
};
