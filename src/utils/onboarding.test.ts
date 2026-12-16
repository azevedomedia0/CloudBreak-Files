import { describe, expect, it } from 'vitest';
import { cleanDisplayName, decideOnboarding } from './onboarding';

describe('decideOnboarding', () => {
  it('shows the welcome screen to a brand-new install', () => {
    expect(decideOnboarding({ done: false, hasExistingData: false, hasSavedSettings: false })).toBe('show');
  });

  it('never shows it twice', () => {
    expect(decideOnboarding({ done: true, hasExistingData: false, hasSavedSettings: false })).toBe('skip');
  });

  it('does not interrupt people who already use the app', () => {
    expect(decideOnboarding({ done: false, hasExistingData: true, hasSavedSettings: false })).toBe('complete-silently');
    expect(decideOnboarding({ done: false, hasExistingData: false, hasSavedSettings: true })).toBe('complete-silently');
  });
});

describe('cleanDisplayName', () => {
  it('trims, collapses spaces and caps the length', () => {
    expect(cleanDisplayName('  Ada   Lovelace ', 'User')).toBe('Ada Lovelace');
    expect(cleanDisplayName('x'.repeat(100), 'User')).toHaveLength(60);
  });

  it('falls back when empty', () => {
    expect(cleanDisplayName('   ', 'User')).toBe('User');
  });
});
