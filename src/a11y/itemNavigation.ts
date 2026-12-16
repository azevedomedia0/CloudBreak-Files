import { createContext, useContext } from 'react';

export type NavMode = 'grid' | 'list';
export type NavKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End';

export interface NavRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface NavEntry {
  id: string;
  rect: NavRect;
  /** Items in the same group are one linear list (Columns view has several). */
  group: string;
}

export const NAV_KEYS: ReadonlySet<string> = new Set([
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End',
]);

const centerX = (r: NavRect) => (r.left + r.right) / 2;
const centerY = (r: NavRect) => (r.top + r.bottom) / 2;

function verticalNeighbor(entries: NavEntry[], from: number, direction: 1 | -1): number {
  const cur = entries[from].rect;
  const tolerance = Math.max(1, (cur.bottom - cur.top) / 2);
  let rowTop: number | null = null;
  const candidates: number[] = [];
  entries.forEach((entry, index) => {
    const delta = (entry.rect.top - cur.top) * direction;
    if (delta <= tolerance) return;
    if (rowTop === null || delta < rowTop - tolerance) {
      rowTop = delta;
      candidates.length = 0;
      candidates.push(index);
    } else if (Math.abs(delta - rowTop) <= tolerance) {
      candidates.push(index);
    }
  });
  if (candidates.length === 0) return -1;
  const x = centerX(cur);
  return candidates.reduce((best, index) =>
    Math.abs(centerX(entries[index].rect) - x) < Math.abs(centerX(entries[best].rect) - x) ? index : best,
  );
}

/**
 * Which entry should receive focus after `key` from entry `from`.
 * Returns -1 when there is nowhere to go (focus stays put).
 * `entries` must be in DOM order.
 */
export function findNavTarget(entries: NavEntry[], from: number, key: NavKey, mode: NavMode): number {
  if (from < 0 || from >= entries.length) return entries.length ? 0 : -1;
  const cur = entries[from];

  if (mode === 'grid') {
    switch (key) {
      case 'ArrowLeft': return from > 0 ? from - 1 : -1;
      case 'ArrowRight': return from < entries.length - 1 ? from + 1 : -1;
      case 'ArrowUp': return verticalNeighbor(entries, from, -1);
      case 'ArrowDown': return verticalNeighbor(entries, from, 1);
      case 'Home': return 0;
      case 'End': return entries.length - 1;
    }
  }

  const sameGroup = entries
    .map((entry, index) => ({ entry, index }))
    .filter(item => item.entry.group === cur.group);
  const position = sameGroup.findIndex(item => item.index === from);

  switch (key) {
    case 'ArrowUp': return position > 0 ? sameGroup[position - 1].index : -1;
    case 'ArrowDown': return position < sameGroup.length - 1 ? sameGroup[position + 1].index : -1;
    case 'Home': return sameGroup[0].index;
    case 'End': return sameGroup[sameGroup.length - 1].index;
    case 'ArrowLeft':
    case 'ArrowRight': {
      const groups = Array.from(new Set(entries.map(entry => entry.group)));
      const next = groups[groups.indexOf(cur.group) + (key === 'ArrowRight' ? 1 : -1)];
      if (next === undefined) return -1;
      const y = centerY(cur.rect);
      let best = -1;
      entries.forEach((entry, index) => {
        if (entry.group !== next) return;
        if (best < 0 || Math.abs(centerY(entry.rect) - y) < Math.abs(centerY(entries[best].rect) - y)) best = index;
      });
      return best;
    }
  }
}

/** Reads every `[data-nav-item]` under `root` in DOM order. */
export function collectNavEntries(root: HTMLElement): { elements: HTMLElement[]; entries: NavEntry[] } {
  const elements = Array.from(root.querySelectorAll<HTMLElement>('[data-nav-item]'));
  const entries = elements.map(el => {
    const r = el.getBoundingClientRect();
    return {
      id: el.dataset.navId ?? '',
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      group: el.closest<HTMLElement>('[data-nav-group]')?.dataset.navGroup ?? 'default',
    };
  });
  return { elements, entries };
}

export function navModeOf(el: HTMLElement): NavMode {
  return el.closest<HTMLElement>('[data-nav-mode]')?.dataset.navMode === 'list' ? 'list' : 'grid';
}

interface NavContextValue {
  /** The one item that is in the Tab order (roving tabindex). */
  tabStopId: string | null;
}

export const NavContext = createContext<NavContextValue>({ tabStopId: null });

/** Id of the item that is currently in the Tab order. Call once per view, not per item. */
export function useNavTabStop(): string | null {
  return useContext(NavContext).tabStopId;
}

/**
 * Props for a navigable item: roving tabindex, listbox/grid semantics and the data attributes
 * the keyboard handler uses to find it.
 */
export function navItemProps(
  tabStopId: string | null,
  id: string,
  selected: boolean,
  role: 'option' | 'row' = 'option',
) {
  return {
    role,
    'aria-selected': selected,
    tabIndex: tabStopId === id ? 0 : -1,
    'data-nav-item': '',
    'data-nav-id': id,
  } as const;
}
