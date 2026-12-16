export type OnboardingDecision = 'show' | 'complete-silently' | 'skip';

export interface OnboardingFacts {
  /** The welcome screen was finished or skipped before. */
  done: boolean;
  /** The app data folder already has data from earlier use (added folders, a vault, ...). */
  hasExistingData: boolean;
  /** Preferences or a profile were saved in this web view before. */
  hasSavedSettings: boolean;
}

/**
 * New people see the welcome screen once. People who already use the app are never interrupted:
 * they are marked as done without it (which also lets the macOS permission prompts run as before).
 */
export function decideOnboarding(facts: OnboardingFacts): OnboardingDecision {
  if (facts.done) return 'skip';
  if (facts.hasExistingData || facts.hasSavedSettings) return 'complete-silently';
  return 'show';
}

/** Name used when the person leaves the field empty or only types spaces. */
export function cleanDisplayName(input: string, fallback: string): string {
  const name = input.trim().replace(/\s+/g, ' ').slice(0, 60);
  return name || fallback;
}
