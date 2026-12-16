import React, { useEffect, useState } from 'react';
import {
  X, Edit3, Share2, ShieldCheck,
  FileText, ExternalLink,
} from '@/src/icons';
import { FileItem, CloudAccount } from '../types';
import {
  fileExtension,
  isEditableDocument,
  isSystemPreviewDocument,
  needsNativeRaster,
} from '../utils/documentKind';
import { formatBytes, formatTimecode } from '../utils/format';
import { PhotoNav, PhotoNavArrows } from './PhotoNavArrows';
import { previewBridge, withNativeRaster } from '../services/previewBridge';
import { FileThumbnail } from './file-browser/FileThumbnail';
import { VideoTrimIcon } from './video-player/VideoTrimIcon';
import { emitFileContextMenu } from '../utils/fileContextMenuBus';
import { useDialogA11y } from '../a11y/useDialogA11y';
import { useReducedMotion } from '../a11y/useReducedMotion';

interface QuickLookModalProps {
  file: FileItem | null;
  accounts: CloudAccount[];
  isOpen: boolean;
  onClose: () => void;
  onEditPhoto: (file: FileItem) => void;
  onOpenDocument: (file: FileItem) => void;
  onOpenVideo: (file: FileItem) => void;
  onShare: (file: FileItem) => void;
  photoNav?: PhotoNav | null;
}

export const QuickLookModal: React.FC<QuickLookModalProps> = ({
  file,
  accounts,
  isOpen,
  onClose,
  onEditPhoto,
  onOpenDocument,
  onOpenVideo,
  onShare,
  photoNav,
}) => {
  const [previewFile, setPreviewFile] = useState<FileItem | null>(file);
  const [docThumb, setDocThumb] = useState<string | null>(null);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isOpen) return;
      if (e.code === 'Space') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowLeft' && photoNav?.hasPrev) {
        e.preventDefault();
        photoNav.onPrev();
      } else if (e.key === 'ArrowRight' && photoNav?.hasNext) {
        e.preventDefault();
        photoNav.onNext();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose, photoNav]);

  useEffect(() => {
    setPreviewFile(file);
    setDocThumb(null);
    if (!isOpen || !file) return;
    let cancelled = false;
    if (needsNativeRaster(file) && file.localPath) {
      void withNativeRaster(file).then(next => {
        if (!cancelled) setPreviewFile(next);
      });
    } else if (isSystemPreviewDocument(file) && file.localPath && previewBridge.available()) {
      void previewBridge.thumbnailUrl(file.localPath, 1024).then(url => {
        if (!cancelled && url) setDocThumb(url);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [file, isOpen]);

  const reducedMotion = useReducedMotion();
  const { dialogProps } = useDialogA11y({ onClose, active: isOpen && !!file && !!previewFile, label: file ? `Quick Look: ${file.name}` : 'Quick Look' });

  if (!isOpen || !file || !previewFile) return null;

  const account = accounts.find(a => a.id === file.accountId);
  const ext = fileExtension(file.name);
  const isPdf = ext === 'pdf' || file.mimeType.toLowerCase().includes('pdf');
  const systemDoc = isSystemPreviewDocument(file);

  const openExternally = () => {
    if (!file.localPath || !previewBridge.available()) return;
    previewBridge.openWithDefaultOrReport(file.localPath, file.name);
  };

  return (
    <div
      {...dialogProps}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xl p-4 animate-fadeIn"
    >
      <div
        className="app-modal-panel relative flex flex-col w-full max-w-4xl max-h-[85vh] rounded-2xl overflow-hidden macos-window animate-scaleUp select-none"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-2.5 macos-toolbar-glass">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5">
              <button
                onClick={onClose}
                className="w-3 h-3 rounded-full bg-[#FF5F56] border border-[#E0443E] hover:opacity-80 transition-opacity flex items-center justify-center group"
                title="Close (Space)"
              >
                <X className="w-2 h-2 text-[#4A0002] opacity-0 group-hover:opacity-100" />
              </button>
              <div className="w-3 h-3 rounded-full bg-[#FFBD2E] border border-[#DEA123]" />
              <div className="w-3 h-3 rounded-full bg-[#27C93F] border border-[#1AAB29]" />
            </div>

            <div className="flex items-center gap-2 pl-2">
              <span className="text-xs font-medium text-neutral-200 truncate max-w-sm">
                {file.name}
              </span>
              {file.encryption.isEncrypted && (
                <span className="flex items-center gap-1 text-[10px] text-cyan-300 bg-cyan-500/20 border border-cyan-400/30 px-1.5 py-0.5 rounded font-mono">
                  <ShieldCheck className="w-3 h-3" /> E2EE
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {file.category === 'photo' && (
              <button
                onClick={() => {
                  onClose();
                  onEditPhoto(previewFile);
                }}
                className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-cyan-400 hover:bg-cyan-300 text-neutral-950 font-semibold text-xs transition-colors shadow-sm"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Open in Studio</span>
              </button>
            )}

            {isEditableDocument(file) && (
              <button
                onClick={() => onOpenDocument(file)}
                className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-[#0060df] hover:bg-[#0250bb] text-white font-semibold text-xs transition-colors shadow-sm"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Edit document</span>
              </button>
            )}

            {systemDoc && file.localPath && previewBridge.available() && (
              <button
                type="button"
                onClick={openExternally}
                className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/15 text-neutral-100 font-semibold text-xs transition-colors shadow-sm border border-white/15"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Open with Default App</span>
              </button>
            )}

            {file.category === 'video' && (
              <button
                onClick={() => {
                  onClose();
                  onOpenVideo(file);
                }}
                className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-neutral-950 font-semibold text-xs transition-colors shadow-sm"
              >
                <VideoTrimIcon className="w-3.5 h-3.5" title="Trim" />
                <span>Open in Cinema Suite</span>
              </button>
            )}

            <button
              onClick={() => {
                onClose();
                onShare(file);
              }}
              className="p-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-neutral-300 transition-colors"
              title="Share Library"
            >
              <Share2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div
          className="flex-1 min-h-[420px] bg-black/40 flex items-center justify-center p-6 relative overflow-hidden"
          onContextMenu={event => {
            event.preventDefault();
            emitFileContextMenu(file, event.clientX, event.clientY);
          }}
        >
          {file.category === 'photo' && photoNav && <PhotoNavArrows nav={photoNav} />}
          {file.category === 'photo' && (
            <img
              src={previewFile.url}
              alt={file.name}
              className="max-h-[60vh] max-w-full object-contain rounded-lg shadow-2xl"
              onContextMenu={event => {
                event.preventDefault();
                emitFileContextMenu(file, event.clientX, event.clientY);
              }}
            />
          )}

          {file.category === 'video' && (
            <video
              src={file.url}
              controls
              autoPlay={!reducedMotion}
              className="max-h-[60vh] max-w-full rounded-lg shadow-2xl"
              onContextMenu={event => {
                event.preventDefault();
                emitFileContextMenu(file, event.clientX, event.clientY);
              }}
            />
          )}

          {file.category !== 'photo' && file.category !== 'video' && isPdf && file.url && file.url !== '#' && (
            <iframe
              title={file.name}
              src={file.url}
              // Untrusted document: block top-navigation and forms; PDF viewers still render.
              sandbox="allow-same-origin"
              referrerPolicy="no-referrer"
              className="w-full h-[60vh] rounded-lg bg-white shadow-2xl border border-white/10"
            />
          )}

          {file.category !== 'photo' && file.category !== 'video' && !isPdf && (docThumb || file.thumbnailUrl) && (
            <img
              src={docThumb || file.thumbnailUrl}
              alt={file.name}
              className="max-h-[60vh] max-w-full object-contain rounded-lg shadow-2xl bg-white"
              onContextMenu={event => {
                event.preventDefault();
                emitFileContextMenu(file, event.clientX, event.clientY);
              }}
            />
          )}

          {file.category !== 'photo' && file.category !== 'video' && !isPdf && !docThumb && !file.thumbnailUrl && (
            <div className="flex flex-col items-center justify-center text-neutral-400 gap-3 max-w-sm text-center">
              <div className="w-28 h-36 rounded-lg overflow-hidden border border-white/10 shadow-lg">
                <FileThumbnail file={file} className="w-full h-full" />
              </div>
              <div className="text-sm font-medium text-neutral-200">{file.name}</div>
              {systemDoc && file.localPath && (
                <button
                  type="button"
                  onClick={openExternally}
                  className="mt-1 flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 text-xs font-medium border border-sky-400/30"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open with Default App
                </button>
              )}
              {!systemDoc && (
                <div className="text-xs text-neutral-500 font-mono flex items-center gap-1.5">
                  <FileText className="w-3.5 h-3.5" />
                  SHA-256: {file.encryption.checksumSha256.slice(0, 24)}…
                </div>
              )}
            </div>
          )}
        </div>

        <div className="px-5 py-3 macos-toolbar-glass flex items-center justify-between text-xs text-neutral-400">
          <div className="flex items-center gap-3">
            <span>{formatBytes(file.sizeBytes)}</span>
            <span>·</span>
            <span>{file.mimeType}</span>
            <span>·</span>
            <span>{account?.name}</span>
            {file.photoExif?.dimensions && (
              <>
                <span>·</span>
                <span className="font-mono">{file.photoExif.dimensions.width} × {file.photoExif.dimensions.height}</span>
              </>
            )}
            {file.videoMeta && (
              <>
                <span>·</span>
                <span className="font-mono">{formatTimecode(file.videoMeta.durationSeconds)} · {file.videoMeta.framerate} fps</span>
              </>
            )}
            {systemDoc && (
              <>
                <span>·</span>
                <span className="text-neutral-500">Preview</span>
              </>
            )}
          </div>

          <div className="text-[11px] text-neutral-400 flex items-center gap-1.5 font-mono">
            <span>Press</span>
            <kbd className="px-1.5 py-0.5 rounded bg-white/10 text-neutral-300 text-[10px]">Space</kbd>
            <span>to close</span>
          </div>
        </div>
      </div>
    </div>
  );
};
