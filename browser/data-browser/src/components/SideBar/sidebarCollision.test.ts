// @wc-ignore-file
import { describe, expect, it } from 'vitest';
import {
  closestCenter,
  type ClientRect,
  type CollisionDetection,
  type DroppableContainer,
} from '@dnd-kit/core';
import { sidebarCollisionDetection } from './useSidebarDnd';

const rect = (
  left: number,
  top: number,
  width: number,
  height: number,
): ClientRect => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

type Args = Parameters<CollisionDetection>[0];
type Target = [id: string, rect: ClientRect, data?: object];

/** A 30px row: the link, indented and narrower than the edges. */
const row = (id: string, top: number, left = 40): Target => [
  id,
  rect(left, top, 240 - left, 30),
];
/** A 12px edge centred on a row border, from the left side of the sidebar. */
const edge = (id: string, border: number): Target => [
  id,
  rect(0, border - 6, 200, 12),
];

// An expanded folder at 100-130 with two children, then a sibling at 190-220.
const tree: Target[] = [
  edge('above-folder', 100),
  row('folder', 100),
  edge('first-in-folder', 130),
  row('child-1', 130, 56),
  edge('between-children', 160),
  row('child-2', 160, 56),
  edge('last-in-folder', 190),
  edge('below-folder', 190),
  row('sibling', 190),
  edge('end', 220),
];

const zones: Target[] = [
  ['trash', rect(8, 400, 100, 56), { zone: 'trash' }],
  ['favorites', rect(116, 400, 100, 56), { zone: 'favorites' }],
];

const makeArgs = (
  targets: Target[],
  collisionRect: ClientRect,
  pointerCoordinates: Args['pointerCoordinates'],
): Args => ({
  active: {} as Args['active'],
  collisionRect,
  pointerCoordinates,
  droppableRects: new Map(targets.map(([id, r]) => [id, r])),
  droppableContainers: targets.map(
    ([id, , data = { parent: 'x' }]) =>
      ({ id, data: { current: data } }) as DroppableContainer,
  ),
});

/** The dragged row was picked up in its middle, at `grabX` from its left. */
const withPointer = (targets: Target[], x: number, y: number, grabX = 100) =>
  makeArgs(targets, rect(x - grabX, y - 15, 200, 30), { x, y });

const pick = (args: Args) => sidebarCollisionDetection(args)[0]?.id;

describe('sidebarCollisionDetection', () => {
  it('drops into an expanded folder from the middle of its row', () => {
    // Picked up near its right end: the dragged row hangs far to the left, so
    // its centre is closer to the edges' centres than to the folder's.
    const args = withPointer([...tree, ...zones], 120, 111, 190);

    expect(closestCenter(args)[0].id).toBe('above-folder');
    expect(pick(args)).toBe('folder');

    for (const y of [108, 115, 122]) {
      expect(pick(withPointer(tree, 120, y, 190))).toBe('folder');
      expect(pick(withPointer(tree, 120, y, 10))).toBe('folder');
    }
  });

  it('picks the edges near the top and bottom border of a row', () => {
    expect(pick(withPointer(tree, 120, 102))).toBe('above-folder');
    expect(pick(withPointer(tree, 120, 107))).toBe('above-folder');
    expect(pick(withPointer(tree, 120, 123))).toBe('first-in-folder');
    expect(pick(withPointer(tree, 120, 128))).toBe('first-in-folder');
  });

  it('keeps the closestCenter winner for edges at the same height', () => {
    const swapped = tree.map(t =>
      t[0] === 'last-in-folder'
        ? edge('below-folder', 190)
        : t[0] === 'below-folder'
          ? edge('last-in-folder', 190)
          : t,
    );

    for (const targets of [tree, swapped]) {
      const args = withPointer(targets, 120, 189);

      expect(pick(args)).toBe(closestCenter(args)[0].id);
    }

    expect(pick(withPointer(tree, 120, 189))).toBe('last-in-folder');
    expect(pick(withPointer(swapped, 120, 189))).toBe('below-folder');
  });

  it('never picks a hidden edge', () => {
    const hidden: Target = ['hidden', rect(0, 0, 0, 0)];
    const args = withPointer([hidden, ...tree], 5, 5);

    expect(sidebarCollisionDetection(args).map(c => c.id)).not.toContain(
      'hidden',
    );
    expect(pick(args)).toBe('above-folder');
  });

  it('picks a zone only while the pointer is inside it', () => {
    const all = [...tree, ...zones];

    expect(pick(withPointer(all, 50, 420))).toBe('trash');
    expect(pick(withPointer(all, 150, 420))).toBe('favorites');
    // In the gap between the zones, and just above them.
    expect(pick(withPointer(all, 112, 420))).toBe('end');
    expect(pick(withPointer(all, 50, 398))).toBe('end');
  });

  it('returns collisions sorted by vertical distance', () => {
    const args = withPointer(tree, 120, 115);
    const [first, ...rest] = sidebarCollisionDetection(args);

    expect(first).toEqual({
      id: 'folder',
      data: { droppableContainer: args.droppableContainers[1], value: 0 },
    });
    expect(rest).toHaveLength(tree.length - 1);
    expect(rest[0].data?.value).toBe(15);
  });

  it('uses closestCenter over everything without a pointer', () => {
    const all: Target[] = [['hidden', rect(0, 0, 0, 0)], ...tree, ...zones];

    for (const over of [rect(0, 96, 200, 30), rect(8, 400, 100, 56)]) {
      const args = makeArgs(all, over, null);

      expect(sidebarCollisionDetection(args)).toEqual(closestCenter(args));
    }

    expect(pick(makeArgs(all, rect(8, 400, 100, 56), null))).toBe('trash');
  });
});
