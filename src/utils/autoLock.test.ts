import { describe, expect, it } from 'vitest';
import { formatCountdown, wasAsleep } from './autoLock';

describe('formatCountdown', () => {
  it('formats minutes and seconds', () => {
    expect(formatCountdown(15 * 60 * 1000)).toBe('15:00');
    expect(formatCountdown(61_000)).toBe('1:01');
    expect(formatCountdown(9_000)).toBe('0:09');
  });

  it('rounds partial seconds up so it never shows 0:00 early', () => {
    expect(formatCountdown(500)).toBe('0:01');
  });

  it('shows hours when needed and clamps negatives', () => {
    expect(formatCountdown(3_723_000)).toBe('1:02:03');
    expect(formatCountdown(-5)).toBe('0:00');
  });
});

describe('wasAsleep', () => {
  it('ignores normal timer jitter', () => {
    expect(wasAsleep(0, 5_200, 5_000)).toBe(false);
    expect(wasAsleep(0, 19_000, 5_000)).toBe(false);
  });

  it('detects a long gap between ticks', () => {
    expect(wasAsleep(0, 120_000, 5_000)).toBe(true);
  });
});
