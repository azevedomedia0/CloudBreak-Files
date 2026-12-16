import React, { Suspense } from 'react';
import { resetFailedLazyLoads } from '../../utils/lazyNamed';
import { BoundaryVariant, ErrorBoundary } from './ErrorBoundary';

interface LazyPanelProps {
  name: string;
  variant?: BoundaryVariant;
  onClose?: () => void;
  resetKeys?: readonly unknown[];
  panelClassName?: string;
  onError?: () => void;
  /** Hide the loading indicator for panels that are usually already cached and invisible while loading. */
  quiet?: boolean;
  children: React.ReactNode;
}

function LoadingFallback({ name, variant }: { name: string; variant: BoundaryVariant }) {
  const pill = (
    <div
      role="status"
      className="px-4 py-2 rounded-2xl bg-neutral-900/90 border border-white/10 text-xs text-neutral-300 shadow-xl"
    >
      Loading {name}…
    </div>
  );
  if (variant === 'modal') {
    return <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/30">{pill}</div>;
  }
  return <div className="flex flex-1 items-center justify-center p-6 min-w-0">{pill}</div>;
}

/** Error boundary + Suspense for a lazily loaded modal or panel. A crash here never reaches the rest of the app. */
export const LazyPanel: React.FC<LazyPanelProps> = ({
  name, variant = 'modal', onClose, resetKeys, panelClassName, onError, quiet = false, children,
}) => (
  <ErrorBoundary
    name={name}
    variant={variant}
    onClose={onClose}
    resetKeys={resetKeys}
    panelClassName={panelClassName}
    onError={onError}
  >
    <Suspense fallback={quiet ? null : <LoadingFallback name={name} variant={variant} />}>
      {children}
    </Suspense>
  </ErrorBoundary>
);

interface LazyModalProps extends Omit<LazyPanelProps, 'quiet' | 'onError' | 'resetKeys'> {
  isOpen: boolean;
}

/**
 * For modals that stay mounted and take an `isOpen` prop: the code is not loaded (and nothing is
 * rendered) until the first time the modal opens. After that it stays mounted, as before. If the
 * modal crashed, closing it unmounts everything so the next open starts clean.
 */
export const LazyModal: React.FC<LazyModalProps> = ({ isOpen, children, ...panel }) => {
  const [opened, setOpened] = React.useState(isOpen);
  const [failed, setFailed] = React.useState(false);
  if (isOpen && !opened) setOpened(true);
  if (!isOpen && failed) {
    resetFailedLazyLoads();
    setFailed(false);
    setOpened(false);
    return null;
  }
  if (!opened) return null;
  return (
    <LazyPanel {...panel} onError={() => setFailed(true)} resetKeys={[isOpen]}>
      {children}
    </LazyPanel>
  );
};
