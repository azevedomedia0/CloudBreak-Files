import React, { useRef } from 'react';
import { ChevronRight, Check } from '@/src/icons';
import { menuItemsOf } from '../../a11y/useMenuKeyboard';

export const MenuSeparator = () => <div role="separator" className="my-1 h-px bg-white/10" />;

export const MenuItem: React.FC<{
  label: string;
  shortcut?: string;
  disabled?: boolean;
  checked?: boolean;
  onClick: () => void;
}> = ({ label, shortcut, disabled, checked, onClick }) => (
  <button
    type="button"
    role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
    aria-checked={checked === undefined ? undefined : checked}
    disabled={disabled}
    onClick={onClick}
    className="group w-full flex items-center gap-2 px-2.5 py-[3px] rounded text-left text-[13px] text-neutral-100 hover:bg-[#0060df] hover:text-white focus-visible:bg-[#0060df] focus-visible:text-white focus-visible:outline-none disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-neutral-100"
  >
    <span className="w-3.5 shrink-0" aria-hidden>{checked && <Check className="w-3.5 h-3.5" />}</span>
    <span className="flex-1 truncate">{label}</span>
    {shortcut && (
      <span className="text-[11px] text-neutral-300 group-hover:text-white/80 group-focus-visible:text-white/80 group-disabled:text-neutral-400">
        {shortcut}
      </span>
    )}
  </button>
);

export const SubmenuItem: React.FC<{
  label: string;
  open: boolean;
  flip: boolean;
  onOpen: () => void;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ label, open, flip, onOpen, onClose, children }) => {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const openWithKeyboard = () => {
    onOpen();
    requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (panel) menuItemsOf(panel)[0]?.focus();
    });
  };

  const closeToTrigger = () => {
    onClose();
    triggerRef.current?.focus();
  };

  return (
    <div className="relative" onMouseEnter={onOpen} onMouseLeave={onClose}>
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={openWithKeyboard}
        onKeyDown={event => {
          if (event.key === 'ArrowRight') {
            event.preventDefault();
            event.stopPropagation();
            openWithKeyboard();
          }
        }}
        className={`w-full flex items-center gap-2 px-2.5 py-[3px] rounded text-left text-[13px] focus-visible:bg-[#0060df] focus-visible:text-white focus-visible:outline-none ${open ? 'bg-[#0060df] text-white' : 'text-neutral-100'}`}
      >
        <span className="w-3.5 shrink-0" aria-hidden />
        <span className="flex-1">{label}</span>
        <ChevronRight className="w-3.5 h-3.5" aria-hidden />
      </button>
      {open && (
        <div
          ref={panelRef}
          role="menu"
          aria-label={label}
          data-menu-scope
          onKeyDown={event => {
            if (event.key === 'ArrowLeft' || event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              closeToTrigger();
            }
          }}
          className={`app-modal-panel absolute top-0 min-w-[180px] p-1 rounded-lg border border-white/15 bg-neutral-800/95 shadow-2xl backdrop-blur-xl ${flip ? 'right-full mr-1' : 'left-full ml-1'}`}
        >
          {children}
        </div>
      )}
    </div>
  );
};
