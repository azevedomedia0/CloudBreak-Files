import React, { useEffect, useRef } from 'react';
import { resolveFocusTrigger, restoreFocus } from './focus';

const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';

/** Enabled items that belong directly to `scope` (not to a nested submenu). */
export function menuItemsOf(scope: HTMLElement): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>(ITEM_SELECTOR)).filter(
    el =>
      el.closest('[data-menu-scope]') === scope &&
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-disabled') !== 'true',
  );
}

/**
 * Keyboard behavior for a `role="menu"` element marked with `data-menu-scope`:
 * focus moves to the first item on open, Arrow/Home/End navigate, Tab and Escape close,
 * and focus returns to the trigger on close.
 */
export function useMenuKeyboard<T extends HTMLElement>(ref: React.RefObject<T | null>, onClose: () => void) {
  const triggerRef = useRef<HTMLElement | null | undefined>(undefined);
  if (triggerRef.current === undefined && typeof document !== 'undefined') {
    triggerRef.current = resolveFocusTrigger();
  }

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const first = menuItemsOf(root)[0];
    (first ?? root).focus({ preventScroll: true });
    return () => {
      restoreFocus(triggerRef.current ?? null);
    };
  }, [ref]);

  return (event: React.KeyboardEvent<T>) => {
    const root = ref.current;
    if (!root) return;
    const target = event.target as HTMLElement;
    const scope = (target.closest('[data-menu-scope]') as HTMLElement | null) ?? root;
    const items = menuItemsOf(scope);
    const index = items.indexOf(target);

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        items[index < 0 ? 0 : (index + 1) % items.length]?.focus();
        break;
      case 'ArrowUp':
        event.preventDefault();
        items[index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length]?.focus();
        break;
      case 'Home':
        event.preventDefault();
        items[0]?.focus();
        break;
      case 'End':
        event.preventDefault();
        items[items.length - 1]?.focus();
        break;
      case 'Tab':
        event.preventDefault();
        onClose();
        break;
      case 'Escape':
        event.preventDefault();
        onClose();
        break;
      default:
        break;
    }
  };
}
