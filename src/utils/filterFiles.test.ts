import { describe, expect, it } from 'vitest';
import type { FileItem } from '../types';
import { filterFiles, sortFiles, type FileFilterOptions } from './filterFiles';

function file(overrides: Partial<FileItem>): FileItem {
  return {
    id: 'f',
    name: 'file.txt',
    folderPath: '/',
    accountId: 'gdrive',
    sizeBytes: 1,
    category: 'document',
    mimeType: 'text/plain',
    updatedAt: '2024-01-01T00:00:00Z',
    url: '',
    tags: [],
    encryption: { isEncrypted: false, algorithm: 'None', keyFingerprint: '', checksumSha256: '', zeroKnowledgeVerified: false },
    version: 1,
    ...overrides,
  } as FileItem;
}

const baseOpts: FileFilterOptions = {
  selectedLibrary: null,
  selectedLibraryId: null,
  selectedAccountId: 'all',
  selectedFolderId: null,
  selectedCategory: 'all',
  searchQuery: '',
};

describe('filterFiles', () => {
  const files = [
    file({ id: '1', name: 'Budget.xlsx', accountId: 'gdrive' }),
    file({ id: '2', name: 'holiday.jpg', accountId: 'dropbox', category: 'photo', tags: ['Summer'] }),
    file({ id: '3', name: 'clip.mov', accountId: 'dropbox', category: 'video', starred: true }),
    file({ id: '4', name: 'nas.txt', sourceId: 'NAS' }),
  ];
  const ids = (list: FileItem[]) => list.map(f => f.id);

  it('hides network-share files unless their source is open', () => {
    expect(ids(filterFiles(files, baseOpts))).toEqual(['1', '2', '3']);
    expect(ids(filterFiles(files, { ...baseOpts, selectedSourceId: 'NAS' }))).toEqual(['4']);
  });

  it('filters by account', () => {
    expect(ids(filterFiles(files, { ...baseOpts, selectedAccountId: 'dropbox' }))).toEqual(['2', '3']);
  });

  it('filters by category and starred', () => {
    expect(ids(filterFiles(files, { ...baseOpts, selectedCategory: 'photo' }))).toEqual(['2']);
    expect(ids(filterFiles(files, { ...baseOpts, starredOnly: true }))).toEqual(['3']);
  });

  it('searches names and tags case-insensitively', () => {
    expect(ids(filterFiles(files, { ...baseOpts, searchQuery: 'BUDGET' }))).toEqual(['1']);
    expect(ids(filterFiles(files, { ...baseOpts, searchQuery: 'summer' }))).toEqual(['2']);
  });

  it('drops files from disconnected accounts', () => {
    expect(ids(filterFiles(files, { ...baseOpts, disconnectedAccountIds: new Set(['dropbox']) }))).toEqual(['1']);
  });
});

describe('sortFiles', () => {
  const files = [
    file({ id: 'a', name: 'banana', sizeBytes: 30, updatedAt: '2024-03-01T00:00:00Z' }),
    file({ id: 'b', name: 'Apple', sizeBytes: 10, updatedAt: '2024-01-01T00:00:00Z' }),
    file({ id: 'c', name: 'cherry', sizeBytes: 20, updatedAt: '2024-02-01T00:00:00Z' }),
  ];
  const ids = (list: FileItem[]) => list.map(f => f.id);

  it('sorts by name ignoring case, and does not mutate the input', () => {
    const copy = [...files];
    expect(ids(sortFiles(files, 'name'))).toEqual(['b', 'a', 'c']);
    expect(files).toEqual(copy);
  });

  it('sorts by size and date in either direction', () => {
    expect(ids(sortFiles(files, 'size', 'desc'))).toEqual(['a', 'c', 'b']);
    expect(ids(sortFiles(files, 'date', 'asc'))).toEqual(['b', 'c', 'a']);
  });
});
