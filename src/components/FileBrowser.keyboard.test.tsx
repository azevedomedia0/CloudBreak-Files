// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { FileBrowser } from './FileBrowser';
import type { FileItem, FolderItem } from '../types';
import type { MacViewMode } from './MacFinderToolbar';

// jsdom has no layout, so the real virtualizer renders no rows. Render every row instead.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 52, size: 52 })),
    getTotalSize: () => count * 52,
    scrollToIndex: () => {},
  }),
}));

const makeFile = (id: string, name: string, category: FileItem['category'] = 'photo'): FileItem => ({
  id,
  name,
  folderPath: '/',
  accountId: 'all',
  sizeBytes: 1024,
  category,
  mimeType: category === 'photo' ? 'image/jpeg' : 'application/octet-stream',
  updatedAt: '2026-01-01T00:00:00Z',
  url: '#',
  tags: [],
  version: 1,
  encryption: {
    isEncrypted: false,
    algorithm: 'AES-256-GCM',
    keyFingerprint: '',
    checksumSha256: '',
    zeroKnowledgeVerified: false,
  },
});

const FILES = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'].map((name, i) =>
  makeFile(`f${i + 1}`, `${name}.jpg`),
);

const FOLDER: FolderItem = {
  id: 'folder-1',
  name: 'Projects',
  accountId: 'all',
  parentId: 'root',
  itemCount: 0,
};
const ROOT: FolderItem = { id: 'root', name: 'Root', accountId: 'all', itemCount: 1 };

const COLUMNS = 3;
const spies = {
  onEditPhoto: vi.fn(),
  onOpenQuickLook: vi.fn(),
  onSelectFolder: vi.fn(),
  onDeleteFile: vi.fn(),
};

/** jsdom has no layout: place nav items on a 3-column grid, 100px per cell. */
function stubLayout() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const items = Array.from(document.querySelectorAll('[data-nav-item]'));
    const index = items.indexOf(this);
    if (index < 0) return new DOMRect(0, 0, 0, 0);
    return new DOMRect((index % COLUMNS) * 100, Math.floor(index / COLUMNS) * 100, 90, 90);
  });
}

const Harness: React.FC<{ viewMode?: MacViewMode; folders?: FolderItem[] }> = ({ viewMode = 'icons', folders = [] }) => {
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const noop = vi.fn();
  return (
    <FileBrowser
      files={FILES}
      accounts={[]}
      selectedAccountId="all"
      selectedFolder={folders.length ? ROOT : null}
      selectedLibrary={null}
      selectedCategory="all"
      selectedFileId={selectedFileId}
      viewMode={viewMode}
      folders={folders}
      onSelectFile={file => setSelectedFileId(file.id)}
      onEditPhoto={spies.onEditPhoto}
      onOpenDocument={noop}
      onOpenVideo={noop}
      onOpenAudio={noop}
      onShareFile={noop}
      onToggleEncrypt={noop}
      onDeleteFile={spies.onDeleteFile}
      onBatchRestore={noop}
      onBatchDelete={noop}
      onRenameFile={noop}
      onDuplicateFiles={() => []}
      onCopyFiles={noop}
      onToggleTag={noop}
      onUnzipFile={noop}
      onOpenQuickLook={spies.onOpenQuickLook}
      onSelectFolder={spies.onSelectFolder}
      onRenameFolder={noop}
      onDuplicateFolders={noop}
      onCopyFolders={noop}
      onDeleteFolders={noop}
      onToggleFolderTag={noop}
      onShareFolder={noop}
    />
  );
};

const options = () => screen.getAllByRole('option');
const tile = (name: string) => screen.getByRole('option', { name });

describe('file tiles (Icons view)', () => {
  beforeEach(() => {
    stubLayout();
    Object.values(spies).forEach(spy => spy.mockClear());
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes a multi-select listbox with exactly one tab stop', () => {
    render(<Harness />);
    const list = screen.getByRole('listbox', { name: 'Files' });
    expect(list.getAttribute('aria-multiselectable')).toBe('true');
    expect(options()).toHaveLength(FILES.length);
    const tabStops = options().filter(el => el.tabIndex === 0);
    expect(tabStops).toHaveLength(1);
    expect(tabStops[0]).toBe(tile('One.jpg'));
  });

  it('is reachable with Tab, and arrow keys move focus in the grid', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.tab();
    expect(document.activeElement).toBe(tile('One.jpg'));

    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(tile('Two.jpg'));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(tile('Five.jpg'));
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(tile('Four.jpg'));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(tile('One.jpg'));
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(tile('Seven.jpg'));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(tile('One.jpg'));
  });

  it('keeps the roving tab stop on the last focused tile', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.tab();
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(tile('Three.jpg').tabIndex).toBe(0);
    expect(tile('One.jpg').tabIndex).toBe(-1);
  });

  it('Enter opens the focused file', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.tab();
    await user.keyboard('{ArrowRight}{Enter}');
    expect(spies.onEditPhoto).toHaveBeenCalledTimes(1);
    expect(spies.onEditPhoto.mock.calls[0][0].id).toBe('f2');
  });

  it('Space toggles selection and Shift+Arrow extends it', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.tab();

    await user.keyboard(' ');
    expect(tile('One.jpg').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('status', { name: '' }).textContent).toContain('1 selected');
    expect(spies.onOpenQuickLook).not.toHaveBeenCalled();

    await user.keyboard(' ');
    expect(screen.queryByText(/selected/)).toBeNull();

    await user.keyboard('{Shift>}{ArrowRight}{ArrowRight}{/Shift}');
    expect(document.activeElement).toBe(tile('Three.jpg'));
    expect(screen.getByText('3 selected')).toBeTruthy();

    await user.keyboard('{Escape}');
    expect(screen.queryByText(/selected/)).toBeNull();
  });

  it('opens the context menu from the keyboard and returns focus on Escape', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.tab();
    await user.keyboard('{ArrowRight}');
    const focused = document.activeElement as HTMLElement;

    await user.keyboard('{ContextMenu}');
    const menu = screen.getByRole('menu', { name: 'Actions for Two.jpg' });
    expect(menu.contains(document.activeElement)).toBe(true);
    expect(within(menu).getByRole('menuitem', { name: 'Open' })).toBe(document.activeElement);

    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: /Open With/ }));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Open' }));

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(focused);
  });

  it('opens the context menu with Shift+F10 and a submenu with ArrowRight', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.tab();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    const menu = screen.getByRole('menu', { name: 'Actions for One.jpg' });

    await user.keyboard('{ArrowDown}{ArrowRight}');
    const submenu = await screen.findByRole('menu', { name: 'Open With' });
    await waitFor(() => expect(submenu.contains(document.activeElement)).toBe(true));

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Open With' })).toBeNull();
    expect(menu.isConnected).toBe(true);
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: /Open With/ }));
  });

  it('Get Info opens a labelled dialog that traps focus and gives it back on Escape', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.tab();
    await user.keyboard('{Control>}i{/Control}');

    const dialog = screen.getByRole('dialog', { name: 'Info for One.jpg' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab();
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(tile('One.jpg'));
  });

  it('opens a folder tile with Enter', async () => {
    const user = userEvent.setup();
    render(<Harness folders={[FOLDER]} />);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('option', { name: 'Projects' }));
    await user.keyboard('{Enter}');
    expect(spies.onSelectFolder).toHaveBeenCalledWith('folder-1');
  });

  it('has no axe violations (Icons view with a menu open)', async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness folders={[FOLDER]} />);
    await user.tab();
    await user.keyboard('{ContextMenu}');
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(', ')}`)).toEqual([]);
  });
});

describe('List view', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const items = Array.from(document.querySelectorAll('[data-nav-item]'));
      const index = items.indexOf(this);
      return index < 0 ? new DOMRect(0, 0, 800, 600) : new DOMRect(0, index * 52, 600, 52);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is a grid whose rows are selectable and navigable with the arrow keys', async () => {
    const user = userEvent.setup();
    render(<Harness viewMode="list" />);
    expect(screen.getByRole('grid', { name: 'Files' }).getAttribute('aria-multiselectable')).toBe('true');
    expect(screen.getAllByRole('row')).toHaveLength(FILES.length + 1);

    await user.tab();
    await user.tab();
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows.filter(row => row.tabIndex === 0)).toHaveLength(1);
    expect(document.activeElement).toBe(rows[0]);

    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(document.activeElement).toBe(rows[2]);
    await user.keyboard(' ');
    expect(rows[2].getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{Enter}');
    expect(spies.onEditPhoto).toHaveBeenCalledTimes(1);
  });
});
