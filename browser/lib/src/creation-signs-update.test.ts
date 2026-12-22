import { it, expect } from 'vitest';
import { Resource } from './resource.js';
import { Datatype } from './datatypes.js';
import { core } from './ontologies/core.js';
import { testStore } from './test-store.js';
import { enableLoro, LoroLoader } from './loro-loader.js';
import type { Commit } from './commit.js';

const JSON_PROP = 'https://example.com/properties/settings';
const ARRAY_PROP = 'https://example.com/properties/members';

// A creation signs the whole history as a Loro update, where it used to sign
// a snapshot. The update must hold everything a snapshot does, and a doc that
// imported it must export the same bytes again: that is what lets a sync send
// the signed commit as a reference (`envelope-refs`).
it('a creation signs an update that holds every container and exports again', async () => {
  const { store, posted } = await testStore();

  for (const [subject, datatype] of [
    [JSON_PROP, Datatype.JSON],
    [ARRAY_PROP, Datatype.RESOURCEARRAY],
    [core.properties.description, Datatype.MARKDOWN],
  ] as const) {
    const property = new Resource(subject);
    store.addResource(property);
    await property.set(core.properties.datatype, datatype, false);
  }

  // What the app does: the creation is signed and posted by `newResource`.
  const drive = await store.newResource({
    isA: 'https://atomicdata.dev/classes/Drive',
    propVals: { [core.properties.name]: 'Drive' },
    noParent: true,
  });
  expect(await drive.save()).toBe('persisted');
  expect(posted[0].isGenesis).toBe(true);
  expect(
    LoroLoader.Loro.decodeImportBlobMeta(
      (posted[0] as Commit).loroUpdate!,
      false,
    ).mode,
  ).toBe('update');

  // The same export, of a doc with more in it.
  const created = new Resource('did:ad:created');
  store.addResource(created);
  await created.set(core.properties.name, 'https://looks-like-a-link', false);
  await created.set(core.properties.description, '# Title', false);
  await created.set(JSON_PROP, { theme: 'dark', nested: { a: [1, 2] } }, false);
  await created.set(ARRAY_PROP, ['did:ad:one', 'did:ad:two'], false);

  // Containers outside `properties`: a rich text body, a nested map with a
  // list in it, and a deleted key.
  const { LoroDoc, LoroMap, LoroList } = LoroLoader.Loro;
  const source = created.getLoroDoc()!;
  const body = source.getText('body');
  body.insert(0, 'Hello world');
  body.mark({ start: 0, end: 5 }, 'bold', true);
  body.delete(5, 1);
  const entry = source.getMap('entries').setContainer('first', new LoroMap());
  const items = entry.setContainer('items', new LoroList());
  items.push('a');
  items.push(2);
  entry.set('gone', true);
  entry.delete('gone');

  const genesis = created.exportLoroDeltaForDrain(true, 'c-creation')!.bytes;

  const meta = LoroLoader.Loro.decodeImportBlobMeta(genesis, false);
  expect(meta.mode).toBe('update');
  expect([...meta.partialStartVersionVector.toJSON().values()]).toEqual([0]);

  const fromUpdate = new LoroDoc();
  fromUpdate.import(genesis);
  const fromSnapshot = new LoroDoc();
  fromSnapshot.import(source.export({ mode: 'snapshot' }));

  for (const doc of [fromUpdate, fromSnapshot]) {
    expect(doc.toJSON()).toEqual(source.toJSON());
    expect(doc.oplogVersion().toJSON()).toEqual(source.oplogVersion().toJSON());
    expect(doc.getText('body').toDelta()).toEqual(body.toDelta());
    expect(doc.getAllChanges()).toEqual(source.getAllChanges());
  }

  const state = fromUpdate.toJSON();
  expect(state.datatypes[JSON_PROP]).toBe('json');
  expect(state.datatypes[ARRAY_PROP]).toBe('resourceArray');
  expect(state.properties[ARRAY_PROP]).toEqual(['did:ad:one', 'did:ad:two']);
  expect(state.entries.first.items).toEqual(['a', 2]);

  // A receiver that edited on top still exports the signed bytes.
  fromUpdate.getMap('properties').set(core.properties.name, 'Later');
  fromUpdate.commit();
  const spans = [...meta.partialEndVersionVector.toJSON()].map(
    ([peer, end]) => ({ id: { peer, counter: 0 }, len: end }),
  );
  expect(fromUpdate.export({ mode: 'updates-in-range', spans })).toEqual(
    genesis,
  );
});

// A doc restored without its history cannot export that history: its first
// commit carries the state as a snapshot, as before.
it('a shallow doc still signs its state as a snapshot', async () => {
  await enableLoro();
  const { LoroDoc } = LoroLoader.Loro;
  const full = new LoroDoc();
  full.getMap('properties').set(core.properties.name, 'First');
  full.commit();
  full.getMap('properties').set(core.properties.name, 'Second');
  full.commit();
  const shallow = full.export({
    mode: 'shallow-snapshot',
    frontiers: full.oplogFrontiers(),
  });

  const restored = new Resource('did:ad:restored');
  restored.setStore((await testStore()).store);
  restored.importLoroUpdate(shallow, true);
  expect(restored.getLoroDoc()!.isShallow()).toBe(true);
  await restored.set(core.properties.name, 'Third', false);
  const { bytes } = restored.exportLoroDeltaForDrain(true)!;
  expect(LoroLoader.Loro.decodeImportBlobMeta(bytes, false).mode).toBe(
    'shallow-snapshot',
  );
  const received = new LoroDoc();
  received.import(bytes);
  expect(received.getMap('properties').get(core.properties.name)).toBe('Third');
});
