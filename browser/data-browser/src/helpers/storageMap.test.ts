import { ai, contacts, dataBrowser, slotId } from '@tomic/lib';
import { describe, expect, it } from 'vitest';
import {
  buildStorageTree,
  squarify,
  tileKind,
  type ResourceUsage,
  type StorageNode,
} from './storageMap';

const row = (
  subject: string,
  parent: string | null,
  loroBytes: number,
  blobBytes = 0,
): ResourceUsage => ({
  subject,
  name: subject,
  parent,
  isA: null,
  loroBytes,
  blobBytes,
});

describe('buildStorageTree bundling', () => {
  const of = (r: ResourceUsage, isA: string) => ({ ...r, isA });

  it('bundles 2+ hidden-class siblings into one node', () => {
    const tree = buildStorageTree(
      [
        row('drive', null, 1),
        of(row('c1', 'drive', 10, 1), ai.classes.aiChat),
        of(row('c2', 'drive', 20), ai.classes.aiChat),
        of(row('m1', 'drive', 5), dataBrowser.classes.meeting),
        row('note', 'drive', 100),
      ],
      'drive',
    );
    const bundle = tree.children.find(c => c.name === 'AI chats (2)')!;

    expect(bundle.children.map(c => c.subject)).toEqual(['c2', 'c1']);
    expect(bundle.totalBytes).toBe(31);
    expect(bundle.ownBytes).toBe(31);
    expect(bundle.totalFileBytes).toBe(1);
    expect(tree.totalBytes).toBe(137);
    expect(tree.children.map(c => c.subject)).toContain('m1');
    expect(tree.children.some(c => c.subject === 'c1')).toBe(false);
  });

  it.each([
    ['the slot', slotId('atomic:drive', 'ai-chats'), undefined],
    ['the folder the drive points to', 'atomic:old', 'did:ad:old'],
  ])('counts %s and loose chats as one entry', (_, folder, pointer) => {
    const chat = (id: string, parent: string) =>
      of(row(id, parent, 10), ai.classes.aiChat);
    const tree = buildStorageTree(
      [
        row('atomic:drive', null, 1),
        row(folder, 'atomic:drive', 5),
        chat('new1', folder),
        chat('new2', folder),
        chat('loose', 'atomic:drive'),
        row('note', 'atomic:drive', 100),
      ],
      'atomic:drive',
      pointer,
    );

    expect(tree.children.map(c => c.name)).toEqual(['note', 'AI chats (3)']);
    expect(tree.children[1].totalBytes).toBe(35);
    expect(tree.children[1].children.map(c => c.subject).sort()).toEqual([
      'loose',
      'new1',
      'new2',
    ]);
    expect(tree.totalBytes).toBe(136);
  });

  it('bundles invites under the drive, not the rows of the Contacts table', () => {
    const contact = (id: string, parent: string) =>
      of(row(id, parent, 1), contacts.classes.contact);
    const tree = buildStorageTree(
      [
        row('drive', null, 1),
        contact('link1', 'drive'),
        contact('link2', 'drive'),
        row('table', 'drive', 1),
        contact('marit', 'table'),
        contact('sam', 'table'),
      ],
      'drive',
    );
    const names = (node: StorageNode) => node.children.map(c => c.name).sort();

    expect(names(tree)).toEqual(['Invites (2)', 'table']);
    expect(names(tree.children.find(c => c.name === 'table')!)).toEqual([
      'marit',
      'sam',
    ]);
  });
});

describe('buildStorageTree', () => {
  it('rolls sizes up and sorts the biggest first', () => {
    const tree = buildStorageTree(
      [
        row('drive', null, 10),
        row('folder', 'drive', 20),
        row('big-file', 'folder', 5, 1000),
        row('note', 'drive', 100),
      ],
      'drive',
    );

    expect(tree.totalBytes).toBe(10 + 20 + 1005 + 100);
    expect(tree.totalFileBytes).toBe(1000);
    expect(tree.children.map(c => c.subject)).toEqual(['folder', 'note']);
    expect(tree.children[0].children[0].subject).toBe('big-file');
  });

  it('survives a parent cycle and a row with an unknown parent', () => {
    const tree = buildStorageTree(
      [
        row('drive', null, 1),
        row('a', 'b', 5),
        row('b', 'a', 5),
        row('c', 'gone', 7),
      ],
      'drive',
    );

    expect(tree.totalBytes).toBeGreaterThanOrEqual(8);
    expect(tree.children.some(c => c.subject === 'c')).toBe(true);
  });
});

describe('squarify', () => {
  it('fills the rectangle with areas proportional to the values', () => {
    const rect = { x: 0, y: 0, w: 1000, h: 600 };
    const tiles = squarify([6, 6, 4, 3, 2, 2, 1], v => v, rect);
    const area = tiles.reduce((s, t) => s + t.rect.w * t.rect.h, 0);

    expect(area).toBeCloseTo(rect.w * rect.h, 0);

    const six = tiles[0].rect.w * tiles[0].rect.h;
    const one = tiles[tiles.length - 1].rect.w * tiles[tiles.length - 1].rect.h;

    expect(six / one).toBeCloseTo(6, 3);
  });

  it('drops empty items', () => {
    expect(squarify([0, 5], v => v, { x: 0, y: 0, w: 10, h: 10 })).toHaveLength(
      1,
    );
  });
});

describe('tileKind', () => {
  const node = (totalBytes: number, totalFileBytes: number): StorageNode => ({
    subject: 'x',
    name: 'x',
    kind: null,
    ownBytes: totalBytes,
    ownFileBytes: totalFileBytes,
    totalBytes,
    totalFileBytes,
    children: [],
  });

  it('tells the four kinds apart', () => {
    expect(tileKind(node(100, 0), false)).toBe('edge');
    expect(tileKind(node(100, 0), true)).toBe('branch');
    expect(tileKind(node(100, 40), true)).toBe('mixed');
    expect(tileKind(node(100, 95), true)).toBe('binary');
    expect(tileKind(node(100, 80), false)).toBe('binary');
  });
});
