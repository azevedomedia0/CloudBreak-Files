import React from 'react';
import { CloudAccount, CloudProviderId, FileItem, FolderItem, RemovableDevice, SharedLibrary } from '../types';
import { QuickLookModal } from './QuickLookModal';
import { PhotoNav } from './PhotoNavArrows';
import type { UserProfile } from './ProfileSettingsModal';
import { RecoveryKeyDialog } from './vault/VaultRecovery';
import type { VaultActions } from '../hooks/useVault';
import type { AppPreferences } from '../utils/appPreferences';
import type { MountedCloudResult } from './AddAccountModal';
import type { CloudSyncPayload } from './CloudProviderIntegrationModal';
import type { CreateP2pLibraryForm, JoinP2pLibraryForm } from './SidebarModals';
import { ErrorBoundary } from './boundaries/ErrorBoundary';
import { LazyModal, LazyPanel } from './boundaries/LazyPanel';
import { lazyNamed } from '../utils/lazyNamed';

const PhotoEditorModal = lazyNamed(() => import('./PhotoEditorModal'), 'PhotoEditorModal');
const VideoPlayerModal = lazyNamed(() => import('./VideoPlayerModal'), 'VideoPlayerModal');
const ShareLibraryModal = lazyNamed(() => import('./ShareLibraryModal'), 'ShareLibraryModal');
const VaultSecurityModal = lazyNamed(() => import('./VaultSecurityModal'), 'VaultSecurityModal');
const ProfileSettingsModal = lazyNamed(() => import('./ProfileSettingsModal'), 'ProfileSettingsModal');
const AddAccountModal = lazyNamed(() => import('./AddAccountModal'), 'AddAccountModal');
const CloudProviderIntegrationModal = lazyNamed(
  () => import('./CloudProviderIntegrationModal'),
  'CloudProviderIntegrationModal',
);
const NewFolderModal = lazyNamed(() => import('./SidebarModals'), 'NewFolderModal');
const NewSharedLibraryModal = lazyNamed(() => import('./SidebarModals'), 'NewSharedLibraryModal');
const AddFavoriteModal = lazyNamed(() => import('./SidebarModals'), 'AddFavoriteModal');
const ConnectServerModal = lazyNamed(() => import('./SidebarModals'), 'ConnectServerModal');
const JoinIncomingLibraryModal = lazyNamed(() => import('./SidebarModals'), 'JoinIncomingLibraryModal');

export interface AppModalsProps {
  selectedFile: FileItem | null;
  photoNav: PhotoNav | null;
  editorPhotoNav?: PhotoNav | null;
  accounts: CloudAccount[];
  folders: FolderItem[];
  isQuickLookOpen: boolean;
  setIsQuickLookOpen: (open: boolean) => void;
  setEditingPhotoFile: (file: FileItem | null) => void;
  onEditPhoto?: (file: FileItem) => void;
  setPlayingVideoFile: (file: FileItem | null) => void;
  sharedLibraries: SharedLibrary[];
  setSharingLibrary: (library: SharedLibrary | null) => void;
  editingPhotoFile: FileItem | null;
  onOpenDocument: (file: FileItem) => void;
  handleSavePhotoVersion: (file: FileItem, dataUrl: string) => void;
  playingVideoFile: FileItem | null;
  handleSaveTrimmedVideo: (file: FileItem) => void;
  videoPlayerInitialTab: 'player' | 'trim' | 'convert';
  canPreviousMedia?: boolean;
  canNextMedia?: boolean;
  onPreviousMedia?: () => void;
  onNextMedia?: () => void;
  sharingLibrary: SharedLibrary | null;
  setSharedLibraries: React.Dispatch<React.SetStateAction<SharedLibrary[]>>;
  selectedLibraryId?: string | null;
  setSelectedLibraryId?: (id: string | null) => void;
  isVaultSecurityOpen: boolean;
  setIsVaultSecurityOpen: (open: boolean) => void;
  isVaultUnlocked: boolean;
  handleToggleVaultLock: (unlocked: boolean, passphrase?: string) => Promise<void>;
  vaultActions: VaultActions;
  pendingRecoveryKey: string | null;
  onDismissRecoveryKey: () => void;
  isProfileSettingsOpen: boolean;
  setIsProfileSettingsOpen: (open: boolean) => void;
  userProfile: UserProfile;
  setUserProfile: (profile: UserProfile) => void;
  appPreferences: AppPreferences;
  setAppPreferences: (prefs: AppPreferences) => void;
  peerId?: string | null;
  swarmListening?: boolean;
  p2pLibraryCount?: number;
  onCheckForUpdates?: () => void | Promise<void>;
  updateChecking?: boolean;
  appVersion?: string | null;
  showToast: (msg: string) => void;
  isAddAccountOpen: boolean;
  setIsAddAccountOpen: (open: boolean) => void;
  setAccounts: React.Dispatch<React.SetStateAction<CloudAccount[]>>;
  setSelectedAccountId: (id: CloudProviderId) => void;
  onMountCloudAccount: (result: MountedCloudResult) => void;
  onSyncCloudLibrary: (payload: CloudSyncPayload) => void;
  integratingAccount: CloudAccount | null;
  setIntegratingAccount: (account: CloudAccount | null) => void;
  isNewFolderOpen: boolean;
  setIsNewFolderOpen: (open: boolean) => void;
  handleCreateFolder: (name: string, category: string) => void;
  isNewLibraryOpen: boolean;
  setIsNewLibraryOpen: (open: boolean) => void;
  handleCreateLibrary: (form: CreateP2pLibraryForm) => void | Promise<void>;
  isJoinIncomingOpen: boolean;
  setIsJoinIncomingOpen: (open: boolean) => void;
  handleJoinIncomingLibrary: (form: JoinP2pLibraryForm) => void | Promise<void>;
  isAddFavoriteOpen: boolean;
  setIsAddFavoriteOpen: (open: boolean) => void;
  networkServers: Array<{ id: string; name: string; desc: string; online: boolean }>;
  removableDevices: RemovableDevice[];
  favoritedSourceIds: ReadonlySet<string>;
  onBrowseFavoriteFolder: () => Promise<boolean>;
  onAddFavoriteNetwork: (serverId: string) => void;
  onAddFavoriteDevice: (deviceId: string) => void;
  isConnectServerOpen: boolean;
  setIsConnectServerOpen: (open: boolean) => void;
  handleAddNetworkServer: (name: string, address: string, protocol: string) => void;
  handleDisconnectAccount: (accountId: string) => void;
}

/** Every modal the app can open. Each one renders nothing while it is closed. */
export const AppModals: React.FC<AppModalsProps> = ({
  selectedFile,
  photoNav,
  editorPhotoNav = null,
  accounts,
  folders,
  isQuickLookOpen,
  setIsQuickLookOpen,
  setEditingPhotoFile,
  onEditPhoto,
  setPlayingVideoFile,
  sharedLibraries,
  setSharingLibrary,
  editingPhotoFile,
  onOpenDocument,
  handleSavePhotoVersion,
  playingVideoFile,
  handleSaveTrimmedVideo,
  videoPlayerInitialTab,
  canPreviousMedia,
  canNextMedia,
  onPreviousMedia,
  onNextMedia,
  sharingLibrary,
  setSharedLibraries,
  selectedLibraryId = null,
  setSelectedLibraryId,
  isVaultSecurityOpen,
  setIsVaultSecurityOpen,
  isVaultUnlocked,
  handleToggleVaultLock,
  vaultActions,
  pendingRecoveryKey,
  onDismissRecoveryKey,
  isProfileSettingsOpen,
  setIsProfileSettingsOpen,
  userProfile,
  setUserProfile,
  appPreferences,
  setAppPreferences,
  peerId = null,
  swarmListening = false,
  p2pLibraryCount = 0,
  onCheckForUpdates,
  updateChecking = false,
  appVersion = null,
  showToast,
  isAddAccountOpen,
  setIsAddAccountOpen,
  setAccounts,
  setSelectedAccountId,
  onMountCloudAccount,
  onSyncCloudLibrary,
  integratingAccount,
  setIntegratingAccount,
  isNewFolderOpen,
  setIsNewFolderOpen,
  handleCreateFolder,
  isNewLibraryOpen,
  setIsNewLibraryOpen,
  handleCreateLibrary,
  isJoinIncomingOpen,
  setIsJoinIncomingOpen,
  handleJoinIncomingLibrary,
  isAddFavoriteOpen,
  setIsAddFavoriteOpen,
  networkServers,
  removableDevices,
  favoritedSourceIds,
  onBrowseFavoriteFolder,
  onAddFavoriteNetwork,
  onAddFavoriteDevice,
  isConnectServerOpen,
  setIsConnectServerOpen,
  handleAddNetworkServer,
  handleDisconnectAccount,
}) => (
  <>
  {/* macOS Quick Look Preview Modal (Spacebar) */}
  <ErrorBoundary name="Quick Look" variant="modal" onClose={() => setIsQuickLookOpen(false)} resetKeys={[isQuickLookOpen]}>
    <QuickLookModal
      file={selectedFile}
      accounts={accounts}
      isOpen={isQuickLookOpen}
      onClose={() => setIsQuickLookOpen(false)}
      onEditPhoto={file => {
        setIsQuickLookOpen(false);
        if (onEditPhoto) onEditPhoto(file);
        else setEditingPhotoFile(file);
      }}
      onOpenDocument={file => {
        setIsQuickLookOpen(false);
        onOpenDocument(file);
      }}
      onOpenVideo={file => setPlayingVideoFile(file)}
      onShare={file => {
        const firstLib = sharedLibraries[0];
        if (firstLib) setSharingLibrary(firstLib);
      }}
      photoNav={photoNav}
    />
  </ErrorBoundary>

  {/* Modal 1: In-Browser Photo Studio */}
  {editingPhotoFile && (
    <LazyPanel name="Photo editor" onClose={() => setEditingPhotoFile(null)}>
      <PhotoEditorModal
        file={editingPhotoFile}
        isOpen={true}
        onClose={() => setEditingPhotoFile(null)}
        onSaveAsVersion={handleSavePhotoVersion}
        photoNav={editorPhotoNav}
      />
    </LazyPanel>
  )}

  {/* Modal 2: Cinema Video Player, Trimmer & Converter */}
  {playingVideoFile && (
    <LazyPanel name="Video player" onClose={() => setPlayingVideoFile(null)}>
      <VideoPlayerModal
        key={playingVideoFile.id}
        file={playingVideoFile}
        isOpen={true}
        onClose={() => setPlayingVideoFile(null)}
        onSaveTrimmedVideo={handleSaveTrimmedVideo}
        initialTab={videoPlayerInitialTab}
        accounts={accounts}
        folders={folders}
        canPreviousMedia={canPreviousMedia}
        canNextMedia={canNextMedia}
        onPreviousMedia={onPreviousMedia}
        onNextMedia={onNextMedia}
      />
    </LazyPanel>
  )}

  {/* Modal 3: Collaborative Shared Media Library Management */}
  {sharingLibrary && (
    <LazyPanel name="Library sharing" onClose={() => setSharingLibrary(null)}>
      <ShareLibraryModal
        library={sharingLibrary}
        isOpen={true}
        onClose={() => setSharingLibrary(null)}
        onUpdateLibrary={updated => {
          setSharedLibraries(prev => prev.map(l => l.id === updated.id ? updated : l));
          setSharingLibrary(updated);
        }}
        onDisconnectLibrary={id => {
          setSharedLibraries(prev => prev.filter(l => l.id !== id));
          if (selectedLibraryId === id) setSelectedLibraryId?.(null);
          setSharingLibrary(null);
          showToast('Disconnected from incoming library');
        }}
      />
    </LazyPanel>
  )}

  {/* Modal 4: Vault Security & Cryptography Key Manager */}
  <LazyModal name="Vault security" isOpen={isVaultSecurityOpen} onClose={() => setIsVaultSecurityOpen(false)}>
    <VaultSecurityModal
      isOpen={isVaultSecurityOpen}
      onClose={() => setIsVaultSecurityOpen(false)}
      isVaultUnlocked={isVaultUnlocked}
      onToggleVaultLock={handleToggleVaultLock}
      vaultActions={vaultActions}
    />
  </LazyModal>

  {/* Modal 4.1: Profile & App Settings */}
  <LazyModal name="Settings" isOpen={isProfileSettingsOpen} onClose={() => setIsProfileSettingsOpen(false)}>
    <ProfileSettingsModal
      isOpen={isProfileSettingsOpen}
      onClose={() => setIsProfileSettingsOpen(false)}
      userProfile={userProfile}
      onUpdateProfile={updated => {
        setUserProfile(updated);
      }}
      preferences={appPreferences}
      onUpdatePreferences={setAppPreferences}
      accounts={accounts}
      isVaultUnlocked={isVaultUnlocked}
      onToggleVaultLock={handleToggleVaultLock}
      vaultActions={vaultActions}
      onShowToast={showToast}
      peerId={peerId}
      swarmListening={swarmListening}
      p2pLibraryCount={p2pLibraryCount}
      onCheckForUpdates={onCheckForUpdates}
      updateChecking={updateChecking}
      appVersion={appVersion}
    />
  </LazyModal>

  {/* Modal 5: Connect / Mount New Cloud Account */}
  <LazyModal name="Add account" isOpen={isAddAccountOpen} onClose={() => setIsAddAccountOpen(false)}>
    <AddAccountModal
      isOpen={isAddAccountOpen}
      onClose={() => setIsAddAccountOpen(false)}
      onAddAccount={onMountCloudAccount}
    />
  </LazyModal>

  {/* Modal 5.1: Cloud Provider Integration & Settings */}
  {integratingAccount && (
    <LazyPanel name="Cloud account settings" onClose={() => setIntegratingAccount(null)}>
      <CloudProviderIntegrationModal
        account={integratingAccount}
        isOpen={true}
        onClose={() => setIntegratingAccount(null)}
        onUpdateAccount={updated => {
          setAccounts(prev => prev.map(a => a.id === updated.id ? updated : a));
          setIntegratingAccount(null);
        }}
        onSyncLibrary={onSyncCloudLibrary}
        onShowToast={showToast}
        onDisconnect={accountId => {
          handleDisconnectAccount(accountId);
          setIntegratingAccount(null);
        }}
      />
    </LazyPanel>
  )}

  {/* Sidebar Action Modals */}
  <LazyModal name="New folder" isOpen={isNewFolderOpen} onClose={() => setIsNewFolderOpen(false)}>
    <NewFolderModal
      isOpen={isNewFolderOpen}
      onClose={() => setIsNewFolderOpen(false)}
      onCreateFolder={handleCreateFolder}
    />
  </LazyModal>

  <LazyModal name="New library" isOpen={isNewLibraryOpen} onClose={() => setIsNewLibraryOpen(false)}>
    <NewSharedLibraryModal
      isOpen={isNewLibraryOpen}
      onClose={() => setIsNewLibraryOpen(false)}
      onCreateLibrary={handleCreateLibrary}
    />
  </LazyModal>

  <LazyModal name="Join library" isOpen={isJoinIncomingOpen} onClose={() => setIsJoinIncomingOpen(false)}>
    <JoinIncomingLibraryModal
      isOpen={isJoinIncomingOpen}
      onClose={() => setIsJoinIncomingOpen(false)}
      onJoinLibrary={handleJoinIncomingLibrary}
    />
  </LazyModal>

  <LazyModal name="Add favorite" isOpen={isAddFavoriteOpen} onClose={() => setIsAddFavoriteOpen(false)}>
    <AddFavoriteModal
      isOpen={isAddFavoriteOpen}
      onClose={() => setIsAddFavoriteOpen(false)}
      networkServers={networkServers}
      removableDevices={removableDevices}
      favoritedSourceIds={favoritedSourceIds}
      onBrowseFolder={onBrowseFavoriteFolder}
      onAddNetwork={onAddFavoriteNetwork}
      onAddDevice={onAddFavoriteDevice}
    />
  </LazyModal>

  <LazyModal name="Connect to server" isOpen={isConnectServerOpen} onClose={() => setIsConnectServerOpen(false)}>
    <ConnectServerModal
      isOpen={isConnectServerOpen}
      onClose={() => setIsConnectServerOpen(false)}
      onAddServer={handleAddNetworkServer}
    />
  </LazyModal>

  {pendingRecoveryKey && (
    <RecoveryKeyDialog recoveryKey={pendingRecoveryKey} isNewVault onClose={onDismissRecoveryKey} />
  )}
  </>
);
