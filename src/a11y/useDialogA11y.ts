import { useEffect, useId, useRef } from 'react';
import { getFocusable, resolveFocusTrigger, restoreFocus, trackBackgroundFocus } from './focus';

export interface DialogA11yOptions {
  /** False while the dialog is not rendered (components that keep the hook above an `if (!isOpen) return null`). */
  active?: boolean;
  /** Called on Escape. Omit when the dialog must not be dismissed with Escape. */
  onClose?: () => void;
  /** Plain `aria-label`; use when the dialog has no visible title element. */
  label?: string;
  /** Set to false for non-modal popovers (no aria-modal, focus is not forced back in). */
  modal?: boolean;
  /** Return focus to the element that opened the dialog on close. Default true. */
  restoreFocusOnClose?: boolean;
  /** CSS selector inside the dialog for the element that should get focus first. */
  initialFocus?: string;
}

interface DialogEntry {
  token: symbol;
  root: HTMLElement;
}

const dialogStack: DialogEntry[] = [];

/**
 * The dialog that owns the keyboard: the most recently opened one, except that a dialog
 * rendered inside another one (effects run child first) always wins over its parent.
 */
function topDialog(): DialogEntry | undefined {
  const leaves = dialogStack.filter(
    entry => !dialogStack.some(other => other !== entry && entry.root.contains(other.root)),
  );
  return leaves[leaves.length - 1];
}

/**
 * Shared dialog behavior: role + aria-modal, labelled by the title element, focus moves in on
 * open, Tab/Shift+Tab are trapped, Escape closes, and focus returns to the trigger on close.
 *
 * Spread `dialogProps` on the dialog root and put `id={titleId}` on its heading.
 */
export function useDialogA11y<T extends HTMLElement = HTMLDivElement>(options: DialogA11yOptions = {}) {
  const { label, active = true, modal = true, restoreFocusOnClose = true, initialFocus } = options;
  const titleId = useId();
  const ref = useRef<T>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const wasActive = useRef(false);
  if (active && !wasActive.current && typeof document !== 'undefined') {
    triggerRef.current = resolveFocusTrigger();
  }
  wasActive.current = active;
  const onCloseRef = useRef(options.onClose);
  onCloseRef.current = options.onClose;

  useEffect(() => {
    const root = ref.current;
    if (!active || !root) return;
    trackBackgroundFocus();
    const entry: DialogEntry = { token: Symbol('dialog'), root };
    dialogStack.push(entry);
    const isTop = () => topDialog() === entry;

    if (!root.contains(document.activeElement)) {
      const preferred = initialFocus ? root.querySelector<HTMLElement>(initialFocus) : null;
      const autofocus = root.querySelector<HTMLElement>('[data-autofocus]');
      const target = preferred ?? autofocus ?? getFocusable(root)[0] ?? root;
      target.focus({ preventScroll: true });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTop() || event.defaultPrevented) return;
      if (event.key === 'Escape' && onCloseRef.current) {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !modal) return;
      const items = getFocusable(root);
      if (items.length === 0) {
        event.preventDefault();
        root.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!root.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && (active === first || active === root)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      if (!modal || !isTop()) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[role="menu"]')) return;
      if (target instanceof Node && !root.contains(target)) {
        const items = getFocusable(root);
        (items[0] ?? root).focus({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
      const index = dialogStack.indexOf(entry);
      if (index >= 0) dialogStack.splice(index, 1);
      if (restoreFocusOnClose) restoreFocus(triggerRef.current ?? null);
    };
  }, [active, modal, restoreFocusOnClose, initialFocus]);

  const dialogProps = {
    ref,
    role: 'dialog' as const,
    'aria-modal': modal ? (true as const) : undefined,
    'aria-label': label,
    'aria-labelledby': label ? undefined : titleId,
    tabIndex: -1,
    'data-a11y-dialog': '',
  };

  return { ref, titleId, dialogProps };
}
