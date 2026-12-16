import { describe, expect, it } from 'vitest';
import type { CloudAccount, FolderItem, SharedLibrary } from '../types';
import { emptyStateCopy, type EmptyStateContext } from './emptyState';

const base: EmptyStateContext = {
  accounts: [{ id: 'dropbox', name: 'Dropbox' } as CloudAccount],
  selectedAccountId: 'all',
  selectedFolder: null,
  selectedLibrary: null,
};

describe('emptyStateCopy', () => {
  it('never promises a cloud upload it cannot do', () => {
    for (const ctx of [base, { ...base, selectedAccountId: 'dropbox' as const }]) {
      const { title, body } = emptyStateCopy(ctx);
      expect(`${title} ${body}`).not.toMatch(/bucket|\bdrag\b|\bdrop (files|here)/i);
    }
  });

  it('tells a first-time user how to get files in', () => {
    expect(emptyStateCopy(base).body).toMatch(/Add a folder/);
  });

  it('names the account for a cloud account view', () => {
    expect(emptyStateCopy({ ...base, selectedAccountId: 'dropbox' }).title).toBe('No files in Dropbox');
  });

  it('is specific for a folder, a library, a device and a search', () => {
    expect(emptyStateCopy({ ...base, selectedFolder: {} as FolderItem }).title).toBe('This folder is empty');
    expect(emptyStateCopy({ ...base, selectedLibrary: {} as SharedLibrary }).title).toMatch(/library/);
    expect(emptyStateCopy({ ...base, selectedSourceId: 'NAS' }).title).toBe('Nothing found here');
    expect(emptyStateCopy({ ...base, systemSearchActive: true }).title).toBe('No matches');
  });

  it('names the category when a media tab is empty', () => {
    expect(emptyStateCopy({ ...base, selectedCategory: 'photo' }).title).toBe('No photos found');
  });
});
