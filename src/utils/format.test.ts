import { describe, expect, it } from 'vitest';
import { formatBytes, formatTimecode } from './format';

describe('formatBytes', () => {
  it('formats zero and small values in bytes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
  });

  it('scales by 1024 and trims trailing zeros', () => {
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5 MB');
  });

  it('honours the decimals argument', () => {
    expect(formatBytes(1234567, 2)).toBe('1.18 MB');
    expect(formatBytes(1234567, 0)).toBe('1 MB');
  });
});

describe('formatTimecode', () => {
  it('formats minutes and seconds, adding hours only when needed', () => {
    expect(formatTimecode(65)).toBe('01:05');
    expect(formatTimecode(3661)).toBe('1:01:01');
  });

  it('includes frames when asked', () => {
    expect(formatTimecode(1.5, true, 30)).toBe('00:01:15');
  });

  it('clamps negative and NaN input to zero', () => {
    expect(formatTimecode(-5)).toBe('00:00');
    expect(formatTimecode(Number.NaN)).toBe('00:00');
  });
});
