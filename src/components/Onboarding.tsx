import React, { useState } from 'react';
import { Cloud, FolderPlus, Shield } from '@/src/icons';
import { useDialogA11y } from '../a11y/useDialogA11y';
import { cleanDisplayName } from '../utils/onboarding';

interface OnboardingProps {
  defaultName: string;
  /** Pick a folder with the native dialog and add it (same as the sidebar's add-folder button). The welcome screen closes first. */
  onAddFolder: () => void | Promise<void>;
  onConnectAccount: () => void;
  /** Called once with the chosen display name when the person finishes or skips. */
  onFinish: (displayName: string) => void;
}

export const Onboarding: React.FC<OnboardingProps> = ({ defaultName, onAddFolder, onConnectAccount, onFinish }) => {
  const [name, setName] = useState('');
  // Escape skips, so the dialog never traps anyone.
  const finish = () => onFinish(cleanDisplayName(name, defaultName));
  const { dialogProps, titleId } = useDialogA11y({ onClose: finish, initialFocus: 'input' });

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/80 backdrop-blur-md p-4">
      <div
        {...dialogProps}
        className="w-full max-w-md bg-neutral-900 border border-neutral-800 rounded-2xl shadow-2xl p-6 space-y-5"
      >
        <div>
          <h2 id={titleId} className="text-lg font-semibold text-neutral-100">Welcome to CloudBreak Files</h2>
          <p className="text-xs text-neutral-400 mt-1">
            One place for your local folders and cloud accounts, with an encrypted vault and private sharing.
            Nothing is uploaded or shared until you choose to.
          </p>
        </div>

        <label className="block space-y-1.5">
          <span className="text-xs font-medium text-neutral-300">What should we call you?</span>
          <input
            type="text"
            value={name}
            onChange={e => setName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') finish();
            }}
            placeholder={defaultName}
            maxLength={60}
            autoComplete="name"
            className="w-full bg-black/50 border border-white/10 rounded-lg px-3 py-2 text-sm text-neutral-100 placeholder:text-neutral-500 focus:outline-none focus:border-sky-400/60"
          />
          <span className="block text-[11px] text-neutral-500">Shown to people you share a library with. You can change it in Settings.</span>
        </label>

        <div className="grid gap-2">
          <button
            type="button"
            onClick={() => {
              finish();
              void onAddFolder();
            }}
            className="flex items-center gap-3 text-left px-3 py-2.5 rounded-xl bg-white/5 border border-white/10 hover:bg-white/10 text-neutral-100 text-sm"
          >
            <FolderPlus className="w-4 h-4 text-sky-400 shrink-0" aria-hidden />
            <span>
              Add a folder
              <span className="block text-[11px] text-neutral-400">Pick a folder on this computer to browse here.</span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => {
              finish();
              onConnectAccount();
            }}
            className="flex items-center gap-3 text-left px-3 py-2.5 rounded-xl bg-white/5 border border-white/10 hover:bg-white/10 text-neutral-100 text-sm"
          >
            <Cloud className="w-4 h-4 text-sky-400 shrink-0" aria-hidden />
            <span>
              Connect a cloud account
              <span className="block text-[11px] text-neutral-400">Google Drive, Dropbox, OneDrive or Nextcloud.</span>
            </span>
          </button>
          <div className="flex items-start gap-3 px-3 py-2 text-[11px] text-neutral-400">
            <Shield className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden />
            <span>The Private Vault encrypts files with a passphrase only you know. You set it the first time you open the vault.</span>
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <button type="button" onClick={finish} className="px-3 py-1.5 rounded-lg text-xs text-neutral-300 hover:bg-white/8">
            Skip for now
          </button>
          <button type="button" onClick={finish} className="px-4 py-1.5 rounded-lg bg-sky-700 text-white text-xs font-medium hover:bg-sky-600">
            Get started
          </button>
        </div>
      </div>
    </div>
  );
};
