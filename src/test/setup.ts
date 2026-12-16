import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// Node-environment tests share this setup file; only touch the DOM when there is one.
const hasDom = typeof window !== 'undefined';

afterEach(() => {
  if (!hasDom) return;
  cleanup();
  document.documentElement.className = '';
});

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

if (hasDom) {
  Object.assign(globalThis, {
    ResizeObserver: globalThis.ResizeObserver ?? NoopObserver,
    IntersectionObserver: globalThis.IntersectionObserver ?? NoopObserver,
  });

  if (typeof window.matchMedia !== 'function') {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
      }) as MediaQueryList;
  }

  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
}
