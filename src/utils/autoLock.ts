/** "12:34" or "1:02:03" for a countdown given in milliseconds (never negative). */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${ss}` : `${minutes}:${ss}`;
}

/**
 * A timer that should fire every `intervalMs` was late by more than `slackMs`. Timers stop while the
 * computer sleeps, so a late tick after a long gap means it was asleep.
 */
export function wasAsleep(previousTick: number, now: number, intervalMs: number, slackMs = 15_000): boolean {
  return now - previousTick > intervalMs + slackMs;
}
