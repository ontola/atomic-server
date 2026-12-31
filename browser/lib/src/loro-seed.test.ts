import { LoroDoc } from 'loro-crdt';
import { describe, it } from 'vitest';
import { buildHomeSeed, putBackHomeEntries } from './home-seed.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import {
  isHiddenFromHistory,
  isSeedChange,
  isSeedRepairChange,
} from './loro-seed.js';
import { Resource } from './resource.js';

const { name, description } = core.properties;
const { drives } = server.properties;
const HOME = 'did:ad:home-of-alice';
const CREATOR = 'did:ad:agent:alice';
const MADE_AT = 1_767_139_200_000;

/** A random 64-bit peer ID, as Loro gives a device. */
const randomPeer = (): `${number}` =>
  `${(BigInt(Math.floor(Math.random() * 2 ** 32)) << 32n) | BigInt(Math.floor(Math.random() * 2 ** 32))}`;

/**
 * A home as a device holds it: its genesis, the private drive's seed (#3408)
 * imported next to it, and then one edit.
 */
async function seededHome(
  peer: `${number}` = randomPeer(),
  ownDrives?: string[],
) {
  const home = new Resource(HOME);
  home.getLoroDoc()!.setPeerId(peer);
  await home.set(name, 'Alice', false);
  await home.set(core.properties.isA, [server.classes.drive], false);
  if (ownDrives) await home.set(drives, ownDrives, false);
  home.getLoroDoc()!.commit({ message: CREATOR, timestamp: MADE_AT });

  for (const seed of buildHomeSeed(HOME, { [description]: 'My drive' }))
    home.importLoroUpdate(seed);

  return home;
}

describe('isSeedChange', () => {
  it('knows the changes of the private drive seed', ({ expect }) => {
    const doc = new LoroDoc();
    for (const seed of buildHomeSeed(HOME, {})) doc.import(seed);

    const changes = [...doc.getAllChanges().values()].flat();

    expect(changes.length).toBeGreaterThan(0);
    expect(changes.every(isSeedChange)).toBe(true);
  });

  it('knows a change someone made is none', ({ expect }) => {
    const doc = new LoroDoc();
    doc.getMap('properties').set(name, 'x');
    // Made offline: no timestamp, no message. Only the peer ID tells it apart.
    doc.commit({ timestamp: 0 });
    doc.getMap('properties').set(name, 'y');
    doc.commit({ timestamp: 0 });

    for (const change of [...doc.getAllChanges().values()].flat())
      expect(isSeedChange(change)).toBe(false);

    const small = new LoroDoc();
    small.setPeerId('7');
    small.getMap('properties').set(name, 'x');
    small.commit({ timestamp: 0 });
    small.getMap('properties').set(name, 'y');
    small.commit({ timestamp: 0, message: 'c-edit' });

    // The first could be a seed; the second has a message and a dependency.
    expect(
      [...small.getAllChanges().values()].flat().map(isSeedChange),
    ).toEqual([true, false]);
  });
});

describe('a private drive seed in the history (#3408)', () => {
  it('is no version of its own', async ({ expect }) => {
    const home = await seededHome();
    await home.set(name, 'Alice B.', false);
    home
      .getLoroDoc()!
      .commit({ message: 'c-edit', timestamp: MADE_AT + 60_000 });

    const history = home.getLoroHistory();

    expect(history.map(v => v.propvals.get(name))).toEqual([
      'Alice',
      'Alice B.',
    ]);

    // Restoring any version keeps what the resource is.
    for (const version of history) {
      expect(version.timestamp).toBeGreaterThanOrEqual(MADE_AT);
      expect(version.propvals.get(core.properties.isA)).toEqual([
        server.classes.drive,
      ]);
    }
  });

  it('leaves nothing to go back to before the first edit', async ({
    expect,
  }) => {
    const home = await seededHome();

    expect(home.hasPriorLoroVersions()).toBe(false);
  });

  it('is not what made the home', async ({ expect }) => {
    for (let i = 0; i < 50; i++) {
      const home = await seededHome();

      expect(home.getCreatedBy()).toBe(CREATOR);
      expect(home.getCreatedAt()).toBe(MADE_AT);
    }
  });
});

/** The changes of `doc` that `putBackHomeEntries` wrote. */
const repairsOf = (doc: LoroDoc, before: Set<string>) =>
  [...doc.getAllChanges().values()]
    .flat()
    .filter(change => !before.has(`${change.counter}@${change.peer}`));

const idsOf = (doc: LoroDoc) =>
  new Set(
    [...doc.getAllChanges().values()]
      .flat()
      .map(change => `${change.counter}@${change.peer}`),
  );

describe('isSeedRepairChange', () => {
  it('knows the changes that put a hidden entry back', async ({ expect }) => {
    const home = await seededHome(randomPeer(), [HOME]);
    const doc = home.getLoroDoc()!;
    const before = idsOf(doc);
    putBackHomeEntries(doc, { [drives]: ['atomic:work', 'atomic:club'] });
    const repairs = repairsOf(doc, before);

    expect(repairs).toHaveLength(2);

    for (const change of repairs) {
      expect(isSeedRepairChange(change)).toBe(true);
      // Not a seed: the genesis lookups keep only skipping seeds.
      expect(isSeedChange(change)).toBe(false);
      expect(isHiddenFromHistory(change)).toBe(true);
    }

    // Neither the seed nor the genesis is one.
    for (const change of [...doc.getAllChanges().values()].flat())
      if (before.has(`${change.counter}@${change.peer}`))
        expect(isSeedRepairChange(change)).toBe(false);
  });

  it('knows a change someone made is none', ({ expect }) => {
    const doc = new LoroDoc();
    doc.setPeerId(`${0xfffffffen << 32n}`);
    doc.getMap('properties').set(name, 'x');
    doc.commit({ timestamp: 0 });
    // Made offline after the first: no timestamp, no message, one dependency.
    const other = new LoroDoc();
    other.import(doc.export({ mode: 'update' }));
    other.setPeerId(randomPeer());
    other.getMap('properties').set(name, 'y');
    other.commit({ timestamp: 0 });

    const changes = [...other.getAllChanges().values()].flat();

    // The first has no dependency, the other an ordinary peer ID.
    expect(changes.map(isSeedRepairChange)).toEqual([false, false]);
  });
});

describe('a private drive repair in the history (#3408)', () => {
  for (const [title, ownDrives] of [
    ['its own list', [HOME]],
    ['the seed list', undefined],
  ] as const) {
    it(`is no version of its own, on ${title}`, async ({ expect }) => {
      const home = await seededHome(randomPeer(), ownDrives && [...ownDrives]);
      const doc = home.getLoroDoc()!;
      const before = idsOf(doc);
      putBackHomeEntries(doc, { [drives]: ['atomic:work'] });
      expect(repairsOf(doc, before).every(isSeedRepairChange)).toBe(true);
      expect(repairsOf(doc, before)).toHaveLength(1);

      await home.set(name, 'Alice B.', false);
      doc.commit({ message: 'c-edit', timestamp: MADE_AT + 60_000 });

      const history = home.getLoroHistory();

      expect(history.map(v => v.propvals.get(name))).toEqual([
        'Alice',
        'Alice B.',
      ]);

      for (const version of history) {
        expect(version.timestamp).toBeGreaterThanOrEqual(MADE_AT);
        expect(version.propvals.get(core.properties.isA)).toEqual([
          server.classes.drive,
        ]);
      }

      // What the repair put back shows in the next version.
      expect(history.at(-1)!.propvals.get(drives)).toContain('atomic:work');
      expect(history[0].propvals.get(drives) ?? []).not.toContain(
        'atomic:work',
      );
    });
  }

  it('leaves nothing to go back to before the first edit', async ({
    expect,
  }) => {
    const home = await seededHome(randomPeer(), [HOME]);
    putBackHomeEntries(home.getLoroDoc()!, { [drives]: ['atomic:work'] });

    expect(home.hasPriorLoroVersions()).toBe(false);
  });
});
