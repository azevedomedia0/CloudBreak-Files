import { useSyncExternalStore } from 'react';

const QUERY = '(prefers-reduced-motion: reduce)';

/** True when the OS asks for reduced motion. */
export function systemPrefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(QUERY).matches;
}

/** True when the OS asks for reduced motion or the in-app "Reduce motion" setting is on. */
export function prefersReducedMotion(): boolean {
  if (systemPrefersReducedMotion()) return true;
  return typeof document !== 'undefined' && document.documentElement.classList.contains('reduce-motion');
}

const listeners = new Set<() => void>();
let teardown: (() => void) | null = null;

function install() {
  const notify = () => listeners.forEach(listener => listener());
  const media = typeof window.matchMedia === 'function' ? window.matchMedia(QUERY) : null;
  media?.addEventListener('change', notify);
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  teardown = () => {
    media?.removeEventListener('change', notify);
    observer.disconnect();
  };
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) install();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      teardown?.();
      teardown = null;
    }
  };
}

/**
 * Reactive form of {@link prefersReducedMotion}. All callers share one media-query listener,
 * so it is cheap to use in components that render many times (icons).
 */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, prefersReducedMotion, () => false);
}

/** Scroll behavior that never animates when motion is reduced. */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}
