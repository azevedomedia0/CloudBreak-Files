import React, { forwardRef, type CSSProperties } from 'react';
import {
  AlignCenterIcon as AnimatedAlignCenterIcon,
  AlignLeftIcon as AnimatedAlignLeftIcon,
  AlignRightIcon as AnimatedAlignRightIcon,
  ArchiveIcon as AnimatedArchiveIcon,
  ArrowDownAZIcon as AnimatedArrowDownAZIcon,
  ArrowDownLeftIcon as AnimatedArrowDownLeftIcon,
  ArrowRightIcon as AnimatedArrowRightIcon,
  ArrowUpRightIcon as AnimatedArrowUpRightIcon,
  BatteryIcon as AnimatedBatteryIcon,
  BellIcon as AnimatedBellIcon,
  BoldIcon as AnimatedBoldIcon,
  CastIcon as AnimatedCastIcon,
  CheckCheckIcon as AnimatedCheckCheckIcon,
  CheckIcon as AnimatedCheckIcon,
  ChevronDownIcon as AnimatedChevronDownIcon,
  ChevronLeftIcon as AnimatedChevronLeftIcon,
  ChevronRightIcon as AnimatedChevronRightIcon,
  ChevronUpIcon as AnimatedChevronUpIcon,
  ClockIcon as AnimatedClockIcon,
  CopyIcon as AnimatedCopyIcon,
  CpuIcon as AnimatedCpuIcon,
  DatabaseIcon as AnimatedDatabaseIcon,
  DownloadIcon as AnimatedDownloadIcon,
  EyeIcon as AnimatedEyeIcon,
  EyeOffIcon as AnimatedEyeOffIcon,
  FileTextIcon as AnimatedFileTextIcon,
  FingerprintIcon as AnimatedFingerprintIcon,
  FolderDownIcon as AnimatedFolderDownIcon,
  FolderInputIcon as AnimatedFolderInputIcon,
  FolderLockIcon as AnimatedFolderLockIcon,
  FolderOpenIcon as AnimatedFolderOpenIcon,
  FolderPlusIcon as AnimatedFolderPlusIcon,
  FolderUpIcon as AnimatedFolderUpIcon,
  ItalicIcon as AnimatedItalicIcon,
  KeyIcon as AnimatedKeyIcon,
  LayersIcon as AnimatedLayersIcon,
  LayoutGridIcon as AnimatedLayoutGridIcon,
  LinkIcon as AnimatedLinkIcon,
  ListIcon as AnimatedListIcon,
  LockIcon as AnimatedLockIcon,
  MapPinIcon as AnimatedMapPinIcon,
  Maximize2Icon as AnimatedMaximize2Icon,
  MaximizeIcon as AnimatedMaximizeIcon,
  MinimizeIcon as AnimatedMinimizeIcon,
  MoonIcon as AnimatedMoonIcon,
  PauseIcon as AnimatedPauseIcon,
  PlayIcon as AnimatedPlayIcon,
  PlusIcon as AnimatedPlusIcon,
  RadioIcon as AnimatedRadioIcon,
  RefreshCwIcon as AnimatedRefreshCwIcon,
  RotateCcwIcon as AnimatedRotateCcwIcon,
  RotateCwIcon as AnimatedRotateCwIcon,
  SearchIcon as AnimatedSearchIcon,
  SettingsIcon as AnimatedSettingsIcon,
  ShieldCheckIcon as AnimatedShieldCheckIcon,
  SparklesIcon as AnimatedSparklesIcon,
  SunIcon as AnimatedSunIcon,
  TerminalIcon as AnimatedTerminalIcon,
  UnderlineIcon as AnimatedUnderlineIcon,
  UploadIcon as AnimatedUploadIcon,
  UserIcon as AnimatedUserIcon,
  UsersIcon as AnimatedUsersIcon,
  WifiIcon as AnimatedWifiIcon,
  XIcon as AnimatedXIcon,
} from 'lucide-animated';
import { useReducedMotion } from '../a11y/useReducedMotion';

type CompatIconProps = React.HTMLAttributes<HTMLElement> & {
  className?: string;
  size?: number | string;
  animateOnHover?: boolean;
  absoluteStrokeWidth?: boolean;
  strokeWidth?: number;
  fill?: string;
  stroke?: string;
  color?: string;
};

type AnimatedHandle = {
  startAnimation: () => void;
  stopAnimation: () => void;
};

/** Map common Tailwind width utilities to pixel sizes for lucide-animated's `size` prop. */
function sizeFromClassName(className?: string): number | undefined {
  if (!className) return undefined;
  const bracket = className.match(/(?:^|\s)w-\[(\d+(?:\.\d+)?)px\]/);
  if (bracket) return Math.round(Number(bracket[1]));
  const tokens = className.split(/\s+/);
  const map: Record<string, number> = {
    'w-2': 8,
    'w-2.5': 10,
    'w-3': 12,
    'w-3.5': 14,
    'w-4': 16,
    'w-5': 20,
    'w-6': 24,
    'w-7': 28,
    'w-8': 32,
    'w-10': 40,
    'w-12': 48,
    'w-16': 64,
  };
  for (const token of tokens) {
    if (map[token] != null) return map[token];
  }
  return undefined;
}

// lucide-animated icons are ForwardRef components with a slightly different prop surface than lucide-react.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function adapt(Icon: React.ComponentType<any>) {
  const Comp = forwardRef<AnimatedHandle, CompatIconProps>(function AdaptedIcon(
    { className, size, style, animateOnHover = true, ...rest },
    ref,
  ) {
    const reducedMotion = useReducedMotion();
    const resolved =
      typeof size === 'number'
        ? size
        : typeof size === 'string' && /^\d+$/.test(size)
          ? Number(size)
          : sizeFromClassName(className) ?? 16;

    return (
      <Icon
        ref={ref}
        className={className}
        size={resolved}
        style={style}
        animateOnHover={animateOnHover && !reducedMotion}
        {...rest}
      />
    );
  });
  Comp.displayName = (Icon as { displayName?: string }).displayName || 'AnimatedIcon';
  return Comp;
}

/** Lucide-animated icons used in the app (hover-animated). Names match lucide-react. */
export const AlignCenter = adapt(AnimatedAlignCenterIcon);
export const AlignLeft = adapt(AnimatedAlignLeftIcon);
export const AlignRight = adapt(AnimatedAlignRightIcon);
export const Archive = adapt(AnimatedArchiveIcon);
export const ArrowDownAZ = adapt(AnimatedArrowDownAZIcon);
export const ArrowDownLeft = adapt(AnimatedArrowDownLeftIcon);
export const ArrowRight = adapt(AnimatedArrowRightIcon);
export const ArrowUpRight = adapt(AnimatedArrowUpRightIcon);
export const Battery = adapt(AnimatedBatteryIcon);
export const Bell = adapt(AnimatedBellIcon);
export const Bold = adapt(AnimatedBoldIcon);
export const Cast = adapt(AnimatedCastIcon);
export const Check = adapt(AnimatedCheckIcon);
export const CheckCheck = adapt(AnimatedCheckCheckIcon);
export const ChevronDown = adapt(AnimatedChevronDownIcon);
export const ChevronLeft = adapt(AnimatedChevronLeftIcon);
export const ChevronRight = adapt(AnimatedChevronRightIcon);
export const ChevronUp = adapt(AnimatedChevronUpIcon);
export const Clock = adapt(AnimatedClockIcon);
export const Copy = adapt(AnimatedCopyIcon);
export const Cpu = adapt(AnimatedCpuIcon);
export const Database = adapt(AnimatedDatabaseIcon);
export const Download = adapt(AnimatedDownloadIcon);
export const Eye = adapt(AnimatedEyeIcon);
export const EyeOff = adapt(AnimatedEyeOffIcon);
export const FileText = adapt(AnimatedFileTextIcon);
export const Fingerprint = adapt(AnimatedFingerprintIcon);
export const FolderDown = adapt(AnimatedFolderDownIcon);
export const FolderInput = adapt(AnimatedFolderInputIcon);
export const FolderLock = adapt(AnimatedFolderLockIcon);
export const FolderOpen = adapt(AnimatedFolderOpenIcon);
export const FolderPlus = adapt(AnimatedFolderPlusIcon);
export const FolderUp = adapt(AnimatedFolderUpIcon);
export const Italic = adapt(AnimatedItalicIcon);
export const Key = adapt(AnimatedKeyIcon);
export const Layers = adapt(AnimatedLayersIcon);
export const LayoutGrid = adapt(AnimatedLayoutGridIcon);
export const Link = adapt(AnimatedLinkIcon);
export const List = adapt(AnimatedListIcon);
export const Lock = adapt(AnimatedLockIcon);
export const MapPin = adapt(AnimatedMapPinIcon);
export const Maximize = adapt(AnimatedMaximizeIcon);
export const Maximize2 = adapt(AnimatedMaximize2Icon);
export const Minimize = adapt(AnimatedMinimizeIcon);
export const Moon = adapt(AnimatedMoonIcon);
export const Pause = adapt(AnimatedPauseIcon);
export const Play = adapt(AnimatedPlayIcon);
export const Plus = adapt(AnimatedPlusIcon);
export const Radio = adapt(AnimatedRadioIcon);
export const RefreshCw = adapt(AnimatedRefreshCwIcon);
export const RotateCcw = adapt(AnimatedRotateCcwIcon);
export const RotateCw = adapt(AnimatedRotateCwIcon);
export const Search = adapt(AnimatedSearchIcon);
export const Settings = adapt(AnimatedSettingsIcon);
export const ShieldCheck = adapt(AnimatedShieldCheckIcon);
export const Sparkles = adapt(AnimatedSparklesIcon);
export const Sun = adapt(AnimatedSunIcon);
export const Terminal = adapt(AnimatedTerminalIcon);
export const Underline = adapt(AnimatedUnderlineIcon);
export const Upload = adapt(AnimatedUploadIcon);
export const User = adapt(AnimatedUserIcon);
export const Users = adapt(AnimatedUsersIcon);
export const Wifi = adapt(AnimatedWifiIcon);
export const X = adapt(AnimatedXIcon);
