import React, { useEffect, useMemo, useState } from 'react';
import { X, Cloud, Loader2, KeyRound, Link2, User, ExternalLink } from '@/src/icons';
import { CloudAccount, FileItem, FolderItem } from '../types';
import { PROVIDER_LOGOS } from '../assets/providerLogos';
import {
  accountIdForProvider,
  cloudService,
  CloudProviderKind,
  cloudOAuth,
  credentialStore,
  defaultEndpoint,
  OAuthProviderStatus,
  supportsOAuth,
} from '../services/cloud';
import { AccessTokenGuide, isTokenProvider } from './cloud/AccessTokenGuide';
import { buildCloudAccount } from '../utils/cloudAccount';
import { useDialogA11y } from '../a11y/useDialogA11y';

export interface MountedCloudResult {
  account: CloudAccount;
  folders: FolderItem[];
  files: FileItem[];
  note?: string;
}

interface AddAccountModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAddAccount: (result: MountedCloudResult) => void;
}

const PROVIDERS: { name: CloudProviderKind; desc: string; auth: 'token' | 'webdav' | 'mega' }[] = [
  { name: 'Google Drive', desc: 'Sign in with Google', auth: 'token' },
  { name: 'Dropbox', desc: 'Sign in with Dropbox', auth: 'token' },
  { name: 'OneDrive', desc: 'Sign in with Microsoft', auth: 'token' },
  { name: 'MEGA Drive', desc: 'Email and password', auth: 'mega' },
  { name: 'Nextcloud', desc: 'WebDAV URL + app password', auth: 'webdav' },
];

export const AddAccountModal: React.FC<AddAccountModalProps> = ({
  isOpen,
  onClose,
  onAddAccount,
}) => {
  const [provider, setProvider] = useState<CloudProviderKind>('Google Drive');
  const [accessToken, setAccessToken] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [mfa, setMfa] = useState('');
  const [endpoint, setEndpoint] = useState(defaultEndpoint('Google Drive'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [oauthStatus, setOauthStatus] = useState<OAuthProviderStatus[]>([]);
  const [signingIn, setSigningIn] = useState(false);
  const [showTokenForm, setShowTokenForm] = useState(false);
  const [googleClientId, setGoogleClientId] = useState('');
  const [googleClientSecret, setGoogleClientSecret] = useState('');

  const meta = useMemo(() => PROVIDERS.find(p => p.name === provider)!, [provider]);

  const { dialogProps, titleId } = useDialogA11y({ onClose, active: isOpen });

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    void cloudOAuth.providers().then(list => {
      if (!cancelled) setOauthStatus(list);
    });
    return () => { cancelled = true; };
  }, [isOpen]);

  if (!isOpen) return null;

  const oauthInfo = oauthStatus.find(p => p.provider === provider);
  const googleSignIn = provider === 'Google Drive';
  const googleConfigured = Boolean(oauthInfo?.configured);
  const oauthReady = meta.auth === 'token' && supportsOAuth(provider) && !googleSignIn && cloudOAuth.available() && Boolean(oauthInfo?.configured);
  const oauthMissing = meta.auth === 'token' && supportsOAuth(provider) && !googleSignIn && cloudOAuth.available() && oauthInfo && !oauthInfo.configured;
  const tokenFormVisible = googleSignIn ? showTokenForm : meta.auth === 'token' && (!oauthReady || showTokenForm);

  const selectProvider = (name: CloudProviderKind) => {
    setProvider(name);
    setEndpoint(defaultEndpoint(name));
    setError(null);
    setShowTokenForm(false);
  };

  const handleOAuthSignIn = async () => {
    setSigningIn(true);
    setError(null);
    try {
      if (provider === 'Google Drive' && !googleConfigured) {
        if (!googleClientId.trim() || !googleClientSecret.trim()) {
          throw new Error('Enter the Google client ID and client secret first.');
        }
        if (!cloudOAuth.available()) {
          throw new Error('Google sign-in needs the desktop app.');
        }
        await cloudOAuth.saveClient('Google Drive', googleClientId, googleClientSecret);
        setOauthStatus(await cloudOAuth.providers());
        setGoogleClientSecret('');
      } else if (provider === 'Google Drive' && !cloudOAuth.available()) {
        throw new Error('Google sign-in needs the desktop app.');
      }
      const { accountId, info, library } = await cloudService.signInWithOAuth(provider);
      const saved = credentialStore.get(accountId);
      const account = buildCloudAccount(provider, info, saved?.endpoint);
      onAddAccount({ account, folders: library.folders, files: library.files });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSigningIn(false);
    }
  };

  const handleCancelSignIn = () => {
    void cloudOAuth.cancel();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { info, library } = await cloudService.connectAndSync({
        provider,
        accessToken: accessToken.trim() || undefined,
        username: username.trim() || undefined,
        password: password.trim() || undefined,
        mfa: mfa.trim() || undefined,
        endpoint: endpoint.trim() || defaultEndpoint(provider),
      });

      const account = buildCloudAccount(provider, info, endpoint.trim());

      onAddAccount({ account, folders: library.folders, files: library.files });
      setAccessToken('');
      setPassword('');
      setMfa('');
      onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(
        message.includes('Failed to fetch') || message.includes('CORS')
          ? `${message} — run the desktop app (Tauri) so API calls bypass browser CORS.`
          : message,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      {...dialogProps}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md p-4"
    >
      <div className="app-modal-panel relative flex flex-col w-full max-w-lg bg-neutral-900 border border-neutral-800 rounded-xl overflow-hidden shadow-2xl max-h-[90vh]">
        <div className="flex items-center justify-between px-6 py-4 border-b border-neutral-800 bg-neutral-950/80 shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-cyan-500/10 text-cyan-400">
              <Cloud className="w-5 h-5" />
            </div>
            <div>
              <h2 id={titleId} className="text-sm font-semibold text-neutral-100">
                Connect Cloud Storage Provider
              </h2>
              <p className="text-xs text-neutral-400 mt-0.5">
                Live API mount into your unified Cloudbreak browser
              </p>
            </div>
          </div>
          <button aria-label="Close"
            type="button"
            onClick={onClose}
            className="p-1.5 text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800 rounded-lg"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5 text-xs overflow-y-auto">
          <div>
            <label className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider block mb-2">
              Cloud Service
            </label>
            <div className="grid grid-cols-2 gap-2">
              {PROVIDERS.map(p => (
                <button
                  type="button"
                  key={p.name}
                  onClick={() => selectProvider(p.name)}
                  className={`p-3 rounded-lg border text-left transition-colors flex items-center gap-2.5 ${
                    provider === p.name
                      ? 'bg-cyan-950/40 border-cyan-500/60 text-cyan-200'
                      : 'bg-neutral-950 border-neutral-800 text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  <img src={PROVIDER_LOGOS[p.name]} alt="" className="w-7 h-7 shrink-0 object-contain" />
                  <div className="min-w-0">
                    <div className="font-semibold text-neutral-200">{p.name}</div>
                    <div className="text-[10px] text-neutral-500 mt-0.5 truncate">{p.desc}</div>
                  </div>
                </button>
              ))}
            </div>
          </div>

          {googleSignIn && (
            <div className="space-y-2.5 rounded-xl border border-sky-500/25 bg-sky-500/5 p-3.5">
              <div className="text-xs font-semibold text-sky-300">Sign in with Google</div>
              <p className="text-[11px] text-neutral-400 leading-relaxed">
                Your browser opens Google. CloudBreak uses the authorization code and PKCE flow, keeps the tokens in the system keychain, and renews them so the Drive account stays connected.
              </p>
              {!googleConfigured && (
                <div className="space-y-2">
                  <p className="text-[11px] text-neutral-400 leading-relaxed">
                    Google requires a Desktop OAuth client. In Google Cloud Console, enable the Drive API, create a Desktop client, and paste its client ID and client secret here. They are saved on this computer for the next sign-in.
                  </p>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider">Google client ID</span>
                    <input
                      value={googleClientId}
                      onChange={e => setGoogleClientId(e.target.value)}
                      autoComplete="off"
                      placeholder="….apps.googleusercontent.com"
                      className="w-full px-3 py-2 rounded-lg bg-neutral-950 border border-neutral-800 text-neutral-100 font-mono text-[11px] focus:outline-none focus:border-cyan-500/50"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider">Google client secret</span>
                    <input
                      type="password"
                      value={googleClientSecret}
                      onChange={e => setGoogleClientSecret(e.target.value)}
                      autoComplete="off"
                      className="w-full px-3 py-2 rounded-lg bg-neutral-950 border border-neutral-800 text-neutral-100 font-mono text-[11px] focus:outline-none focus:border-cyan-500/50"
                    />
                  </label>
                </div>
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleOAuthSignIn()}
                  disabled={signingIn || busy}
                  className="px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-neutral-950 font-bold disabled:opacity-60 flex items-center gap-2"
                >
                  {signingIn ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ExternalLink className="w-3.5 h-3.5" />}
                  {signingIn ? 'Waiting for Google…' : 'Sign in with Google'}
                </button>
                {signingIn && (
                  <button type="button" onClick={handleCancelSignIn} className="px-3 py-2 rounded-lg bg-neutral-800 text-neutral-300 font-medium">
                    Cancel
                  </button>
                )}
              </div>
              {!cloudOAuth.available() && (
                <p className="text-[11px] text-amber-200/80">Google sign-in finishes in the desktop app, which receives the browser redirect.</p>
              )}
              <button
                type="button"
                onClick={() => setShowTokenForm(v => !v)}
                className="text-[10px] text-neutral-500 hover:text-neutral-300 underline underline-offset-2"
              >
                {showTokenForm ? 'Hide the access token option' : 'Use an access token instead (expires in about an hour)'}
              </button>
            </div>
          )}

          {oauthReady && (
            <div className="space-y-2.5 rounded-xl border border-sky-500/25 bg-sky-500/5 p-3.5">
              <div className="text-xs font-semibold text-sky-300">Sign in with {provider}</div>
              <p className="text-[11px] text-neutral-400 leading-relaxed">
                Your browser opens the {provider} sign-in page. CloudBreak keeps the sign-in in your system keychain and renews it automatically, so the account stays connected.
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleOAuthSignIn()}
                  disabled={signingIn || busy}
                  className="px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-neutral-950 font-bold disabled:opacity-60 flex items-center gap-2"
                >
                  {signingIn ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ExternalLink className="w-3.5 h-3.5" />}
                  {signingIn ? 'Waiting for the browser…' : `Sign in with ${provider}`}
                </button>
                {signingIn && (
                  <button type="button" onClick={handleCancelSignIn} className="px-3 py-2 rounded-lg bg-neutral-800 text-neutral-300 font-medium">
                    Cancel
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setShowTokenForm(v => !v)}
                className="text-[10px] text-neutral-500 hover:text-neutral-300 underline underline-offset-2"
              >
                {showTokenForm ? 'Hide the access token option' : 'Use an access token instead (expires in about an hour)'}
              </button>
            </div>
          )}

          {oauthMissing && oauthInfo && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5 text-[11px] text-amber-100/90 leading-relaxed">
              Browser sign-in for {provider} is not set up in this build. Set <span className="font-mono">{oauthInfo.envVar}</span> to your OAuth client ID
              (register <span className="font-mono">{oauthInfo.redirectUriExample}</span> as the redirect URI) and restart. Steps are in
              <span className="font-mono"> docs/cloud-accounts.md</span>. Until then you can paste an access token below.
            </div>
          )}

          {tokenFormVisible && (
            <div className="space-y-2.5">
              <label className="block space-y-1.5">
                <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5" /> Access token
                </span>
                <textarea
                  value={accessToken}
                  onChange={e => setAccessToken(e.target.value)}
                  required
                  rows={3}
                  placeholder="Paste a bearer access token with files.read scope"
                  className="w-full px-3 py-2 rounded-lg bg-neutral-950 border border-neutral-800 text-neutral-100 font-mono text-[11px] focus:outline-none focus:border-cyan-500/50"
                />
              </label>
              <p className="text-[10px] text-amber-200/80">
                A pasted token cannot be renewed. When it expires the account shows “reconnect”.
              </p>
              {isTokenProvider(provider) && <AccessTokenGuide provider={provider} />}
            </div>
          )}

          {meta.auth === 'mega' && (
            <>
              <label className="block space-y-1.5">
                <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider flex items-center gap-1.5">
                  <User className="w-3.5 h-3.5" />
                  MEGA email
                </span>
                <input
                  type="email"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  required
                  autoComplete="username"
                  placeholder="you@example.com"
                  className="w-full px-3 py-2 rounded-lg bg-neutral-950 border border-neutral-800 text-neutral-100 focus:outline-none focus:border-cyan-500/50"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5" />
                  MEGA password
                </span>
                <input
                  type="password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  autoComplete="current-password"
                  className="w-full px-3 py-2 rounded-lg bg-neutral-950 border border-neutral-800 text-neutral-100 focus:outline-none focus:border-cyan-500/50"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider">
                  Authenticator code
                </span>
                <input
                  inputMode="numeric"
                  value={mfa}
                  onChange={e => setMfa(e.target.value)}
                  autoComplete="one-time-code"
                  placeholder="Only if the account uses two-factor sign-in"
                  className="w-full px-3 py-2 rounded-lg bg-neutral-950 border border-neutral-800 text-neutral-100 focus:outline-none focus:border-cyan-500/50"
                />
              </label>
              <p className="text-[10px] text-neutral-500 leading-relaxed">
                CloudBreak signs in to MEGA with this email and password, then keeps the session so the file list can be read again. The password itself is not saved.
              </p>
            </>
          )}

          {meta.auth === 'webdav' && (
            <>
              <label className="block space-y-1.5">
                <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider flex items-center gap-1.5">
                  <User className="w-3.5 h-3.5" />
                  Username
                </span>
                <input
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  required
                  autoComplete="username"
                  className="w-full px-3 py-2 rounded-lg bg-neutral-950 border border-neutral-800 text-neutral-100 focus:outline-none focus:border-cyan-500/50"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5" />
                  App password
                </span>
                <input
                  type="password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                  className="w-full px-3 py-2 rounded-lg bg-neutral-950 border border-neutral-800 text-neutral-100 focus:outline-none focus:border-cyan-500/50"
                />
              </label>
            </>
          )}

          {meta.auth !== 'mega' && (
          <label className="block space-y-1.5">
            <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider flex items-center gap-1.5">
              <Link2 className="w-3.5 h-3.5" /> Endpoint
            </span>
            <input
              value={endpoint}
              onChange={e => setEndpoint(e.target.value)}
              required
              className="w-full px-3 py-2 rounded-lg bg-neutral-950 border border-neutral-800 text-neutral-100 font-mono text-[11px] focus:outline-none focus:border-cyan-500/50"
            />
            {meta.auth === 'webdav' && (
              <p className="text-[10px] text-neutral-500">
                Example: https://cloud.example.org/remote.php/dav/files/your-username
              </p>
            )}
            <p className="text-[10px] text-neutral-500">
              Mounts into account slot <span className="font-mono text-neutral-400">{accountIdForProvider(provider)}</span>
            </p>
          </label>
          )}

          {error && (
            <div className="px-3 py-2 rounded-lg bg-rose-950/40 border border-rose-800/50 text-rose-200 text-[11px]">
              {error}
            </div>
          )}

          <div className="pt-1 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="px-4 py-2 rounded-lg bg-neutral-800 hover:bg-neutral-750 text-neutral-300 font-medium"
            >
              Cancel
            </button>
            {(meta.auth === 'webdav' || meta.auth === 'mega' || tokenFormVisible) && (
            <button
              type="submit"
              disabled={busy}
              className="px-5 py-2 rounded-lg bg-cyan-400 hover:bg-cyan-300 text-neutral-950 font-bold disabled:opacity-60 flex items-center gap-2"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {busy ? 'Connecting…' : 'Mount Account'}
            </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
