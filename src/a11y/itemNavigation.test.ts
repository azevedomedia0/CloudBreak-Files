import { describe, expect, it } from 'vitest';
import { findNavTarget, type NavEntry } from './itemNavigation';

const cell = (id: string, col: number, row: number, group = 'default'): NavEntry => ({
  id,
  group,
  rect: { left: col * 100, top: row * 100, right: col * 100 + 90, bottom: row * 100 + 90 },
});

// 3 columns x 2 rows, plus a short third row with a single item
const grid = [
  cell('a', 0, 0), cell('b', 1, 0), cell('c', 2, 0),
  cell('d', 0, 1), cell('e', 1, 1), cell('f', 2, 1),
  cell('g', 1, 2),
];

describe('findNavTarget (grid)', () => {
  it('moves left and right in DOM order', () => {
    expect(findNavTarget(grid, 0, 'ArrowRight', 'grid')).toBe(1);
    expect(findNavTarget(grid, 3, 'ArrowLeft', 'grid')).toBe(2);
    expect(findNavTarget(grid, 0, 'ArrowLeft', 'grid')).toBe(-1);
    expect(findNavTarget(grid, 6, 'ArrowRight', 'grid')).toBe(-1);
  });

  it('moves up and down to the same column in the next row', () => {
    expect(findNavTarget(grid, 1, 'ArrowDown', 'grid')).toBe(4);
    expect(findNavTarget(grid, 4, 'ArrowUp', 'grid')).toBe(1);
    expect(findNavTarget(grid, 2, 'ArrowDown', 'grid')).toBe(5);
  });

  it('picks the nearest item when the next row is shorter', () => {
    expect(findNavTarget(grid, 5, 'ArrowDown', 'grid')).toBe(6);
    expect(findNavTarget(grid, 3, 'ArrowDown', 'grid')).toBe(6);
  });

  it('has nowhere to go past the first or last row', () => {
    expect(findNavTarget(grid, 0, 'ArrowUp', 'grid')).toBe(-1);
    expect(findNavTarget(grid, 6, 'ArrowDown', 'grid')).toBe(-1);
  });

  it('Home and End jump to the ends', () => {
    expect(findNavTarget(grid, 4, 'Home', 'grid')).toBe(0);
    expect(findNavTarget(grid, 4, 'End', 'grid')).toBe(6);
  });
});

describe('findNavTarget (list with groups)', () => {
  const list = [
    cell('f1', 0, 0, 'folders'), cell('f2', 0, 1, 'folders'),
    cell('x1', 1, 0, 'files'), cell('x2', 1, 1, 'files'), cell('x3', 1, 2, 'files'),
  ];

  it('Up and Down stay inside the group', () => {
    expect(findNavTarget(list, 0, 'ArrowDown', 'list')).toBe(1);
    expect(findNavTarget(list, 1, 'ArrowDown', 'list')).toBe(-1);
    expect(findNavTarget(list, 3, 'ArrowUp', 'list')).toBe(2);
    expect(findNavTarget(list, 2, 'ArrowUp', 'list')).toBe(-1);
  });

  it('Left and Right jump to the neighbouring group at the same height', () => {
    expect(findNavTarget(list, 1, 'ArrowRight', 'list')).toBe(3);
    expect(findNavTarget(list, 4, 'ArrowLeft', 'list')).toBe(1);
    expect(findNavTarget(list, 0, 'ArrowLeft', 'list')).toBe(-1);
  });

  it('Home and End stay inside the group', () => {
    expect(findNavTarget(list, 3, 'Home', 'list')).toBe(2);
    expect(findNavTarget(list, 2, 'End', 'list')).toBe(4);
  });
});
