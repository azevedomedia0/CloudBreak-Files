import React, { useState } from 'react';
import { AlertTriangle, Check, Copy, Key } from '@/src/icons';
import type { VaultActions } from '../../hooks/useVault';

const MIN_PASSPHRASE_LEN = 8;

const inputClass =
  'w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3 py-2 text-xs text-neutral-200 focus:outline-none focus:border-cyan-500 font-mono';
const primaryButton =
  'px-3 py-1.5 rounded-xl text-xs font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 hover:bg-cyan-500/30 disabled:opacity-40 transition-all';
const linkButton = 'text-[11px] text-cyan-400 hover:underline text-left';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        });
      }}
      className="text-[11px] text-cyan-400 hover:underline flex items-center gap-1 shrink-0"
    >
      {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
}

function RecoveryKeyBox({ recoveryKey }: { recoveryKey: string }) {
  return (
    <div className="p-3 bg-neutral-950 border border-neutral-800 rounded-lg space-y-2">
      <div className="flex justify-end">
        <CopyButton text={recoveryKey} />
      </div>
      <div
        data-testid="recovery-key"
        className="font-mono text-xs text-neutral-100 break-all select-all leading-relaxed"
      >
        {recoveryKey}
      </div>
    </div>
  );
}

/** Shows a recovery key once after a vault is created. It cannot be closed until the user confirms. */
export const RecoveryKeyDialog: React.FC<{
  recoveryKey: string;
  isNewVault?: boolean;
  onClose: () => void;
}> = ({ recoveryKey, isNewVault = false, onClose }) => {
  const [saved, setSaved] = useState(false);
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 backdrop-blur-md p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Vault recovery key"
        className="w-full max-w-md bg-neutral-900 border border-neutral-800 rounded-xl shadow-2xl p-5 space-y-4"
      >
        <div className="flex items-center gap-2">
          <Key className="w-4 h-4 text-cyan-400" />
          <h2 className="text-sm font-semibold text-neutral-100">
            {isNewVault ? 'Save your vault recovery key' : 'Vault recovery key'}
          </h2>
        </div>
        <p className="text-xs text-neutral-400">
          If you lose the vault data on this device, or forget your passphrase, this key is the only way to open
          your encrypted files again. Store it somewhere safe and separate from this device, such as a password
          manager. Anyone who has it can read your vault files, so do not share it.
        </p>
        <RecoveryKeyBox recoveryKey={recoveryKey} />
        {isNewVault && (
          <label className="flex items-start gap-2 text-xs text-neutral-300 cursor-pointer">
            <input
              type="checkbox"
              checked={saved}
              onChange={e => setSaved(e.target.checked)}
              className="mt-0.5"
            />
            <span>I saved my recovery key.</span>
          </label>
        )}
        <div className="flex justify-end">
          <button type="button" disabled={isNewVault && !saved} onClick={onClose} className={primaryButton}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};

function PassphraseField({
  value,
  onChange,
  placeholder,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  label: string;
}) {
  return (
    <input
      type="password"
      aria-label={label}
      value={value}
      onChange={e => onChange(e.target.value)}
      placeholder={placeholder}
      autoComplete="off"
      className={inputClass}
    />
  );
}

function checkNewPassphrase(next: string, confirm: string): string | null {
  if ([...next].length < MIN_PASSPHRASE_LEN) return `New passphrase must be at least ${MIN_PASSPHRASE_LEN} characters`;
  if (next !== confirm) return 'The new passphrases do not match';
  return null;
}

type Mode = 'closed' | 'recover' | 'change' | 'show';

/**
 * Change passphrase and show recovery key while unlocked; recover the vault while locked.
 * Every action re-asks for what it needs and shows failures inline.
 */
export const VaultRecoverySection: React.FC<{
  isVaultUnlocked: boolean;
  actions: VaultActions;
}> = ({ isVaultUnlocked, actions }) => {
  const [mode, setMode] = useState<Mode>('closed');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [oldPass, setOldPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [confirmPass, setConfirmPass] = useState('');
  const [revealed, setRevealed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const open = (next: Mode) => {
    setMode(current => (current === next ? 'closed' : next));
    setRecoveryKey('');
    setOldPass('');
    setNewPass('');
    setConfirmPass('');
    setRevealed(null);
    setError(null);
    setDone(null);
  };

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await task();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const submitRecover = () =>
    run(async () => {
      const problem = checkNewPassphrase(newPass, confirmPass);
      if (problem) throw new Error(problem);
      await actions.recoverVault(recoveryKey, newPass);
    });

  const submitChange = () =>
    run(async () => {
      const problem = checkNewPassphrase(newPass, confirmPass);
      if (problem) throw new Error(problem);
      await actions.changePassphrase(oldPass, newPass);
      setOldPass('');
      setNewPass('');
      setConfirmPass('');
      setDone('Passphrase changed. Your encrypted files did not need to change.');
    });

  const submitShow = () =>
    run(async () => {
      setRevealed(await actions.showRecoveryKey(oldPass));
      setOldPass('');
    });

  return (
    <div className="space-y-2" data-testid="vault-recovery">
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {isVaultUnlocked ? (
          <>
            <button type="button" className={linkButton} onClick={() => open('change')}>
              Change passphrase
            </button>
            <button type="button" className={linkButton} onClick={() => open('show')}>
              Show recovery key
            </button>
          </>
        ) : (
          <button type="button" className={linkButton} onClick={() => open('recover')}>
            Forgot your passphrase or lost vault data? Recover vault
          </button>
        )}
      </div>

      {mode === 'recover' && !isVaultUnlocked && (
        <form
          className="p-3 rounded-xl bg-white/5 border border-white/5 space-y-2"
          onSubmit={e => {
            e.preventDefault();
            void submitRecover();
          }}
        >
          <p className="text-[11px] text-neutral-400">
            Enter the recovery key you saved when the vault was created, then choose a new passphrase. Your existing
            encrypted files stay readable. If a vault already exists on this device, it is replaced after a copy is kept.
          </p>
          <textarea
            aria-label="Recovery key"
            value={recoveryKey}
            onChange={e => setRecoveryKey(e.target.value)}
            placeholder="CBRK1-XXXXX-XXXXX-..."
            rows={3}
            spellCheck={false}
            autoComplete="off"
            className={`${inputClass} resize-none`}
          />
          <PassphraseField label="New passphrase" value={newPass} onChange={setNewPass} placeholder="New passphrase (8+ characters)" />
          <PassphraseField label="Confirm new passphrase" value={confirmPass} onChange={setConfirmPass} placeholder="Confirm new passphrase" />
          <button type="submit" disabled={busy || !recoveryKey.trim()} className={primaryButton}>
            {busy ? 'Recovering…' : 'Recover and unlock'}
          </button>
        </form>
      )}

      {mode === 'change' && isVaultUnlocked && (
        <form
          className="p-3 rounded-xl bg-white/5 border border-white/5 space-y-2"
          onSubmit={e => {
            e.preventDefault();
            void submitChange();
          }}
        >
          <p className="text-[11px] text-neutral-400">
            Your files are not re-encrypted. Only the key that protects them is re-locked with the new passphrase.
          </p>
          <PassphraseField label="Current passphrase" value={oldPass} onChange={setOldPass} placeholder="Current passphrase" />
          <PassphraseField label="New passphrase" value={newPass} onChange={setNewPass} placeholder="New passphrase (8+ characters)" />
          <PassphraseField label="Confirm new passphrase" value={confirmPass} onChange={setConfirmPass} placeholder="Confirm new passphrase" />
          <button type="submit" disabled={busy || !oldPass || !newPass} className={primaryButton}>
            {busy ? 'Changing…' : 'Change passphrase'}
          </button>
        </form>
      )}

      {mode === 'show' && isVaultUnlocked && (
        <form
          className="p-3 rounded-xl bg-white/5 border border-white/5 space-y-2"
          onSubmit={e => {
            e.preventDefault();
            void submitShow();
          }}
        >
          {revealed ? (
            <>
              <RecoveryKeyBox recoveryKey={revealed} />
              <p className="text-[11px] text-neutral-400">
                Anyone with this key can read your vault files. Store it away from this device.
              </p>
            </>
          ) : (
            <>
              <p className="text-[11px] text-neutral-400">Enter your passphrase to show the recovery key.</p>
              <PassphraseField label="Vault passphrase" value={oldPass} onChange={setOldPass} placeholder="Vault passphrase" />
              <button type="submit" disabled={busy || !oldPass} className={primaryButton}>
                {busy ? 'Checking…' : 'Show recovery key'}
              </button>
            </>
          )}
        </form>
      )}

      {error && (
        <div role="alert" className="flex items-start gap-1.5 text-[11px] text-amber-300">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
      {done && (
        <div role="status" className="flex items-start gap-1.5 text-[11px] text-emerald-300">
          <Check className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{done}</span>
        </div>
      )}
    </div>
  );
};
