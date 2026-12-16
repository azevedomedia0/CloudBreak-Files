import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useMenuKeyboard } from '../../a11y/useMenuKeyboard';
import { MenuItem, MenuSeparator, SubmenuItem } from './MenuParts';
import { FileItem } from '../../types';
import { isEditableDocument, isMacAppBundle, isPdfDocument } from '../../utils/documentKind';
import { isZipArchive } from '../../utils/unzipArchive';

const SUGGESTED_TAGS = ['Favorite', 'Work', 'Personal', 'Review', 'Final'];

export interface FileContextMenuProps {
  file: FileItem;
  targets: FileItem[];
  x: number;
  y: number;
  onClose: () => void;
  onOpen: (file: FileItem) => void;
  onQuickLook: (file: FileItem) => void;
  onGetInfo: (file: FileItem) => void;
  onRename: (file: FileItem) => void;
  onDuplicate: (files: FileItem[]) => void;
  onCopy: (files: FileItem[]) => void;
  onShare: (file: FileItem) => void;
  onUnzip?: (file: FileItem) => void;
  onTrash: (files: FileItem[]) => void;
  onToggleTag: (files: FileItem[], tag: string) => void;
  onToggleEncrypt?: (file: FileItem) => void;
  onDownload?: (file: FileItem) => void;
}

export const FileContextMenu: React.FC<FileContextMenuProps> = ({
  file,
  targets,
  x,
  y,
  onClose,
  onOpen,
  onQuickLook,
  onGetInfo,
  onRename,
  onDuplicate,
  onCopy,
  onShare,
  onUnzip,
  onTrash,
  onToggleTag,
  onToggleEncrypt,
  onDownload,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [flipSubmenu, setFlipSubmenu] = useState(false);
  const [submenu, setSubmenu] = useState<'open' | 'tags' | null>(null);
  const multiple = targets.length > 1;
  const menuLabel = multiple ? `Actions for ${targets.length} items` : `Actions for ${file.name}`;
  const onMenuKeyDown = useMenuKeyboard(menuRef, onClose);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nextX = x + rect.width > window.innerWidth - 8 ? Math.max(8, window.innerWidth - rect.width - 8) : x;
    const nextY = y + rect.height > window.innerHeight - 8 ? Math.max(8, window.innerHeight - rect.height - 8) : y;
    setPos({ x: nextX, y: nextY });
    setFlipSubmenu(nextX + rect.width + 220 > window.innerWidth);
  }, [x, y]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    const onScroll = () => onClose();
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [onClose]);

  const run = (action: () => void) => {
    action();
    onClose();
  };

  const isApp = isMacAppBundle(file);
  const openWith = [
    { id: 'quick-look', label: 'Quick Look', enabled: true, action: () => onQuickLook(file) },
    { id: 'app', label: 'Open Application', enabled: isApp, action: () => onOpen(file) },
    { id: 'photo', label: 'Photo Studio', enabled: file.category === 'photo' && !isApp, action: () => onOpen(file) },
    { id: 'video', label: 'Video Player', enabled: file.category === 'video', action: () => onOpen(file) },
    { id: 'audio', label: 'Audio Player', enabled: file.category === 'audio', action: () => onOpen(file) },
    {
      id: 'document',
      label: isPdfDocument(file) ? 'Open Document' : 'Document Editor',
      enabled: isEditableDocument(file),
      action: () => onOpen(file),
    },
    {
      id: 'archive',
      label: 'Extract Archive',
      enabled: !!onUnzip && isZipArchive(file) && !multiple,
      action: () => onUnzip?.(file),
    },
  ].filter(item => item.enabled);

  const tags = Array.from(new Set([...targets.flatMap(item => item.tags), ...SUGGESTED_TAGS]));

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={menuLabel}
      data-menu-scope
      className="app-modal-panel fixed z-[80] min-w-[220px] p-1 rounded-lg border border-white/15 bg-neutral-800/95 text-neutral-100 shadow-2xl backdrop-blur-xl"
      style={{ left: pos.x, top: pos.y }}
      onMouseDown={event => event.stopPropagation()}
      onKeyDown={event => {
        onMenuKeyDown(event);
        event.stopPropagation();
      }}
      onContextMenu={event => event.preventDefault()}
    >
      <MenuItem label="Open" onClick={() => run(() => onOpen(file))} />
      <SubmenuItem
        label="Open With"
        open={submenu === 'open'}
        flip={flipSubmenu}
        onOpen={() => setSubmenu('open')}
        onClose={() => setSubmenu(current => current === 'open' ? null : current)}
      >
        {openWith.map(item => (
          <MenuItem key={item.id} label={item.label} onClick={() => run(item.action)} />
        ))}
      </SubmenuItem>
      {onUnzip && isZipArchive(file) && !multiple && (
        <MenuItem label="Unzip / Extract" onClick={() => run(() => onUnzip(file))} />
      )}

      {onDownload && file.remote && !multiple && (
        <MenuItem label="Download…" onClick={() => run(() => onDownload(file))} />
      )}
      <MenuSeparator />
      <MenuItem label="Move to Trash" onClick={() => run(() => onTrash(targets))} />
      <MenuSeparator />
      <MenuItem label="Get Info" shortcut="⌘I" onClick={() => run(() => onGetInfo(file))} />
      <MenuItem label="Rename" disabled={multiple} onClick={() => run(() => onRename(file))} />
      <MenuItem label="Duplicate" shortcut="⌘D" onClick={() => run(() => onDuplicate(targets))} />
      <MenuItem label="Quick Look" shortcut="⌘Y" onClick={() => run(() => onQuickLook(file))} />
      <MenuSeparator />
      <MenuItem label="Copy" shortcut="⌘C" onClick={() => run(() => onCopy(targets))} />
      <MenuItem label="Share…" onClick={() => run(() => onShare(file))} />
      {onToggleEncrypt && !multiple && (
        <MenuItem
          label={file.encryption.isEncrypted ? 'Decrypt with Vault' : 'Encrypt with Vault'}
          onClick={() => run(() => onToggleEncrypt(file))}
        />
      )}
      <MenuSeparator />
      <SubmenuItem
        label="Tags"
        open={submenu === 'tags'}
        flip={flipSubmenu}
        onOpen={() => setSubmenu('tags')}
        onClose={() => setSubmenu(current => current === 'tags' ? null : current)}
      >
        {tags.map(tag => {
          const checked = targets.every(item => item.tags.includes(tag));
          return (
            <MenuItem
              key={tag}
              label={tag}
              checked={checked}
              onClick={() => run(() => onToggleTag(targets, tag))}
            />
          );
        })}
      </SubmenuItem>
    </div>
  );
};

export const FileRenameField: React.FC<{
  file: FileItem;
  x: number;
  y: number;
  onCommit: (name: string) => void;
  onCancel: () => void;
}> = ({ file, x, y, onCommit, onCancel }) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState({ x, y });

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const rect = input.getBoundingClientRect();
    const nextX = x + rect.width > window.innerWidth - 8 ? Math.max(8, window.innerWidth - rect.width - 8) : x;
    const nextY = y + rect.height > window.innerHeight - 8 ? Math.max(8, window.innerHeight - rect.height - 8) : y;
    setPos({ x: nextX, y: nextY });
    const dot = input.value.lastIndexOf('.');
    input.focus();
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  }, [x, y]);

  const commit = () => {
    const next = inputRef.current?.value.trim() ?? '';
    if (!next || next === file.name) onCancel();
    else onCommit(next);
  };

  return (
    <input
      ref={inputRef}
      defaultValue={file.name}
      aria-label="Rename"
      className="fixed z-[80] w-64 px-2 py-1 rounded-md border border-sky-400 bg-neutral-950 text-sm text-neutral-100 shadow-2xl outline-none"
      style={{ left: pos.x, top: pos.y }}
      onMouseDown={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          onCancel();
        }
      }}
      onBlur={commit}
    />
  );
};
