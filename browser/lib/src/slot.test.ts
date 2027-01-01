import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { LoroDoc, LoroList } from 'loro-crdt';
import { decodeB64, encodeB64 } from './base64.js';
import { Datatype } from './datatypes.js';
import { enableLoro, LoroLoader } from './loro-loader.js';
import { commits } from './ontologies/commits.js';
import { core } from './ontologies/core.js';
import { Resource } from './resource.js';
import {
  buildMarkedSlot,
  buildSlotSeed,
  createSlotSeed,
  isSlotId,
  slotId,
  slotMadeAt,
  slotMarks,
  slotSeedCanonical,
  slotSeedPeer,
  verifySlotId,
  type SlotSeed,
} from './slot.js';
import { testStore } from './test-store.js';
import type { JSONValue } from './value.js';

interface SeedCase {
  origin: string;
  key: string;
  name: string;
  isA: string[];
  extra: Record<string, Record<string, JSONValue>>;
  id: string;
  canonical: string;
  peer: string;
  update: string;
}

const fixture: {
  ids: { origin: string; key: string; id: string }[];
  badKeys: string[];
  badOrigins: string[];
  seeds: SeedCase[];
  merge: {
    id: string;
    list: string;
    items: string[];
    rust: string;
    typescript: string;
    createdAt: string;
    createdBy: string;
  };
} = JSON.parse(
  readFileSync(
    new URL('../../../lib/tests/fixtures/slots.json', import.meta.url),
    'utf8',
  ),
);

const DRIVE = 'atomic:driveGenesis';

const datatypes: Record<string, Datatype> = {
  string: Datatype.STRING,
  markdown: Datatype.MARKDOWN,
  slug: Datatype.SLUG,
  uri: Datatype.URI,
  date: Datatype.DATE,
  boolean: Datatype.BOOLEAN,
  json: Datatype.JSON,
  atomicUrl: Datatype.ATOMIC_URL,
  resourceArray: Datatype.RESOURCEARRAY,
};

function fixtureSeed({ extra, ...input }: SeedCase): SlotSeed {
  return createSlotSeed({
    ...input,
    extra: Object.fromEntries(
      Object.entries(extra).map(([prop, typed]) => {
        const [[tag, value]] = Object.entries(typed);

        return [prop, { datatype: datatypes[tag], value }];
      }),
    ),
  });
}

const everything = (doc: LoroDoc) => doc.export({ mode: 'update' });

const load = (...updates: Uint8Array[]): LoroDoc => {
  const doc = new LoroLoader.Loro.LoroDoc();

  for (const update of updates) {
    expect(doc.import(update).pending).toBeFalsy();
  }

  return doc;
};

beforeAll(() => enableLoro());

describe('slot ids', () => {
  it('are the ones the fixture has', () => {
    for (const { origin, key, id } of fixture.ids) {
      expect(slotId(origin, key)).toBe(id);
      expect(isSlotId(id)).toBe(true);
      expect(verifySlotId(id, origin, key)).toBe(true);
      const legacy = id.replace('atomic:', 'did:ad:');
      expect(verifySlotId(legacy, origin, key)).toBe(true);
    }
  });

  it('refuse what is not an origin or key', () => {
    for (const key of fixture.badKeys) {
      expect(() => slotId(DRIVE, key), key).toThrow();
    }

    for (const origin of fixture.badOrigins) {
      expect(() => slotId(origin, 'trash'), origin).toThrow();
    }

    const id = slotId(DRIVE, 'trash');
    expect(verifySlotId(id, DRIVE, 'comments')).toBe(false);
    expect(isSlotId('atomic:slot:abc')).toBe(false);
    expect(isSlotId(id.toUpperCase())).toBe(false);
  });
});

describe('slot seeds', () => {
  it('have the hash input, peer and bytes the fixture has', () => {
    for (const seedCase of fixture.seeds) {
      const seed = fixtureSeed(seedCase);
      expect(seed.id).toBe(seedCase.id);
      expect(slotSeedCanonical(seed)).toBe(seedCase.canonical);
      expect(slotSeedPeer(seed)).toBe(seedCase.peer);

      const doc = buildSlotSeed(seed);
      const rust = load(decodeB64(seedCase.update));
      expect(doc.exportJsonUpdates()).toEqual(rust.exportJsonUpdates());
      expect(encodeB64(everything(doc))).toBe(seedCase.update);
      expect(doc.peerIdStr).not.toBe(seedCase.peer);
    }
  });

  it.runIf(process.env.PRINT_SLOT_FIXTURE)('prints its merge half', () => {
    const seed = fixtureSeed(fixture.seeds[0]);
    const doc = buildMarkedSlot(
      seed,
      seed.origin,
      'atomic:agent:typescript',
      1_700_000_001_000,
    );
    const list = doc.getMap('properties').get(fixture.merge.list) as LoroList;
    list.push('https://example.com/typescript');
    doc.commit();
    console.info(`TYPESCRIPT ${encodeB64(everything(doc))} ${seed.id}`);
    for (const { origin, key } of fixture.ids)
      console.info(`ID ${slotId(origin, key)}`);
  });

  it('merge with the ones Rust wrote, either way round', () => {
    const { merge } = fixture;
    const rust = decodeB64(merge.rust);
    const typescript = decodeB64(merge.typescript);

    for (const updates of [
      [rust, typescript],
      [typescript, rust],
    ]) {
      const doc = load(...updates);
      const { properties } = doc.toJSON();
      expect([...properties[merge.list]].sort()).toEqual(merge.items);

      expect(merge.id).toBe(fixture.seeds[0].id);
      expect(slotMarks(doc)[0]).toEqual({
        madeAt: Number(merge.createdAt),
        agent: merge.createdBy,
      });
    }
  });

  it('refuse rights, what is derived, numbers and doubles', () => {
    const make = (prop: string, datatype: Datatype, value: JSONValue) => () =>
      createSlotSeed({
        origin: DRIVE,
        key: 'x',
        name: 'X',
        isA: [core.classes.class],
        extra: { [prop]: { datatype, value } },
      });

    for (const name of ['read', 'write', 'append', 'drive', 'createdAt']) {
      const prop = `https://atomicdata.dev/properties/${name}`;
      expect(make(prop, Datatype.STRING, 'x'), name).toThrow();
    }

    const prop = 'https://example.com/p';
    expect(make(prop, Datatype.STRING, 'x')).not.toThrow();
    expect(make(prop, Datatype.INTEGER, 1)).toThrow();
    expect(make(prop, Datatype.JSON, [1])).toThrow();
    // Rust would write `https://example.com/`.
    expect(make(prop, Datatype.ATOMIC_URL, 'https://example.com')).toThrow();
    expect(make(prop, Datatype.STRING, '\ud800')).toThrow();
    expect(make(prop, Datatype.JSON, { a: '\ud800' })).toThrow();
    expect(make(core.properties.name, Datatype.STRING, 'Y')).toThrow();
  });
});

describe('who made a slot', () => {
  const seed = () =>
    createSlotSeed({
      origin: DRIVE,
      key: 'x',
      name: 'X',
      isA: [core.classes.class],
    });

  it('is the oldest mark, whatever arrived first', async () => {
    const { store } = await testStore();
    const a = everything(
      buildMarkedSlot(seed(), DRIVE, 'atomic:agent:a', 2e12),
    );
    const b = everything(
      buildMarkedSlot(seed(), DRIVE, 'atomic:agent:b', 19e11),
    );

    for (const [first, second] of [
      [a, b],
      [b, a],
    ]) {
      const resource = new Resource(seed().id);
      resource.setStore(store);
      resource.applyHydratedValues([[commits.properties.loroUpdate, first]]);
      resource.loading = false;
      expect(resource.importLoroUpdate(second).complete).toBe(true);
      const doc = resource.getLoroDoc()!;

      // Somebody editing later is not a maker.
      doc.getMap('properties').set(core.properties.name, 'Y');
      doc.commit({ timestamp: 18e11, message: 'atomic:agent:c' });

      expect(resource.getCreatedBy()).toBe('atomic:agent:b');
      expect(resource.getCreatedAt()).toBe(19e11);
      expect(slotMadeAt(doc)).toBe(2e12);
    }

    store.setServerConnected(false);
  });
});
