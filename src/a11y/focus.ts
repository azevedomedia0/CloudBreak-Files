const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'audio[controls]',
  'video[controls]',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function isRendered(el: HTMLElement): boolean {
  if (el.hidden || el.closest('[inert]') || el.closest('[aria-hidden="true"]')) return false;
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  return !style || (style.display !== 'none' && style.visibility !== 'hidden');
}

/** Tabbable descendants of `root`, in DOM order. */
export function getFocusable(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(el => {
    if (el.tabIndex < 0 && !el.hasAttribute('contenteditable')) return false;
    return isRendered(el);
  });
}

const TRANSIENT_SELECTOR = '[role="menu"], [data-a11y-dialog]';
let lastBackgroundFocus: HTMLElement | null = null;
let tracking = false;

/**
 * Remembers the last focused element that is not inside a menu or dialog, so a
 * dialog opened from a menu item can still return focus to the original trigger.
 */
function trackBackgroundFocus() {
  if (tracking || typeof document === 'undefined') return;
  tracking = true;
  document.addEventListener('focusin', event => {
    const target = event.target;
    if (target instanceof HTMLElement && !target.closest(TRANSIENT_SELECTOR)) {
      lastBackgroundFocus = target;
    }
  });
}

/** The element that should get focus back once a menu or dialog closes. */
export function resolveFocusTrigger(): HTMLElement | null {
  trackBackgroundFocus();
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    active !== document.body &&
    !active.closest(TRANSIENT_SELECTOR)
  ) {
    return active;
  }
  return lastBackgroundFocus;
}

/**
 * Focus `el` if it is still attached and focus was lost with the closed dialog/menu
 * (it is on `<body>`). Focus the user already moved elsewhere is left alone.
 */
export function restoreFocus(el: HTMLElement | null): boolean {
  if (!el || !el.isConnected) return false;
  const active = document.activeElement;
  if (active && active !== document.body && active !== el) return false;
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

export { trackBackgroundFocus };
