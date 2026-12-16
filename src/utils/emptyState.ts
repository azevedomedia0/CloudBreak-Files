import type { CloudAccount, CloudProviderId, FileCategory, FolderItem, SharedLibrary } from '../types';

export interface EmptyStateCopy {
  title: string;
  body: string;
}

export interface EmptyStateContext {
  accounts: CloudAccount[];
  selectedAccountId: CloudProviderId;
  selectedFolder: FolderItem | null;
  selectedLibrary: SharedLibrary | null;
  selectedCategory?: FileCategory;
  /** Network share name or removable device id when one is open. */
  selectedSourceId?: string | null;
  systemSearchActive?: boolean;
}

const CATEGORY_NOUN: Partial<Record<FileCategory, string>> = {
  photo: 'photos',
  video: 'videos',
  audio: 'audio files',
  document: 'documents',
  archive: 'encrypted files',
};

/** What to say when the current view has nothing in it, based on where the user is looking. */
export function emptyStateCopy(ctx: EmptyStateContext): EmptyStateCopy {
  if (ctx.systemSearchActive) {
    return {
      title: 'No matches',
      body: 'Nothing matches that search. Try a different name or fewer words.',
    };
  }
  if (ctx.selectedLibrary) {
    return {
      title: 'This library has no files yet',
      body: 'Add files to it from a folder or an account, then share the invite with the people who should see them.',
    };
  }
  if (ctx.selectedSourceId) {
    return {
      title: 'Nothing found here',
      body: 'This device or share has no files we can show. Check that it is still connected.',
    };
  }
  const noun = ctx.selectedCategory ? CATEGORY_NOUN[ctx.selectedCategory] : undefined;
  if (noun) {
    return {
      title: `No ${noun} found`,
      body: `None of your added folders or connected accounts contain ${noun} yet.`,
    };
  }
  if (ctx.selectedFolder) {
    return { title: 'This folder is empty', body: 'There are no files in this folder.' };
  }
  if (ctx.selectedAccountId === 'all') {
    return {
      title: 'No files yet',
      body: 'Add a folder from Local Files in the sidebar, or connect a cloud account, to see your files here.',
    };
  }
  const name = ctx.accounts.find(a => a.id === ctx.selectedAccountId)?.name ?? 'this account';
  return { title: `No files in ${name}`, body: 'There are no files here, or the account has not synced yet.' };
}
