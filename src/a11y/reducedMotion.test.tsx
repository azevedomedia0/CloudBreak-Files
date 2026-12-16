// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import { prefersReducedMotion, scrollBehavior, useReducedMotion } from './useReducedMotion';
import { Toast } from '../components/Toast';

vi.mock('lucide-animated', async () => {
  const { createElement } = await import('react');
  const { readFileSync } = await import('node:fs');
  const stub = ({ animateOnHover }: { animateOnHover?: boolean }) =>
    createElement('svg', { 'data-testid': 'icon', 'data-animate-on-hover': String(animateOnHover) });
  const names = readFileSync('src/icons/animated.tsx', 'utf8').matchAll(/^\s+(\w+) as Animated\w+,/gm);
  return Object.fromEntries(Array.from(names, match => [match[1], stub]));
});

function mockSystemPreference(initial: boolean) {
  let matches = initial;
  const listeners = new Set<() => void>();
  vi.spyOn(window, 'matchMedia').mockImplementation(
    query =>
      ({
        get matches() {
          return matches;
        },
        media: query,
        addEventListener: (_: string, fn: () => void) => listeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      }) as unknown as MediaQueryList,
  );
  return (next: boolean) => {
    matches = next;
    listeners.forEach(fn => fn());
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('prefers-reduced-motion', () => {
  it('follows the operating system setting', () => {
    mockSystemPreference(true);
    expect(prefersReducedMotion()).toBe(true);
    expect(scrollBehavior()).toBe('auto');
  });

  it('also follows the in-app Reduce motion toggle', () => {
    mockSystemPreference(false);
    expect(prefersReducedMotion()).toBe(false);
    expect(scrollBehavior()).toBe('smooth');
    document.documentElement.classList.add('reduce-motion');
    expect(prefersReducedMotion()).toBe(true);
  });

  it('useReducedMotion reacts to changes without a reload', async () => {
    const setSystem = mockSystemPreference(false);
    const { result } = renderHook(() => useReducedMotion());
    expect(result.current).toBe(false);

    act(() => setSystem(true));
    expect(result.current).toBe(true);

    act(() => setSystem(false));
    expect(result.current).toBe(false);

    await act(async () => {
      document.documentElement.classList.add('reduce-motion');
      await Promise.resolve();
    });
    expect(result.current).toBe(true);
  });

  it('turns hover animation off for animated icons', async () => {
    const { Bell } = await import('../icons/animated');
    mockSystemPreference(true);
    const { rerender } = render(<Bell />);
    expect(screen.getByTestId('icon').getAttribute('data-animate-on-hover')).toBe('false');

    mockSystemPreference(false);
    document.documentElement.className = '';
    await act(async () => {
      rerender(<Bell />);
      await Promise.resolve();
    });
    expect(screen.getByTestId('icon').getAttribute('data-animate-on-hover')).toBe('true');
  });

  it('ships a CSS media query that stops animations but keeps spinners moving', () => {
    const css = readFileSync('src/index.css', 'utf8');
    const block = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(block).toContain('animation-duration: 0.01ms !important');
    expect(block).toContain('transition-duration: 0.01ms !important');
    expect(block).toMatch(/\.animate-spin\s*{[^}]*animation-iteration-count: infinite/);
  });
});

describe('Toast', () => {
  it('keeps a polite live region mounted so new messages are announced', () => {
    const { rerender } = render(<Toast message={null} />);
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');

    rerender(<Toast message="Settings saved" />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toContain('Settings saved');
  });
});
