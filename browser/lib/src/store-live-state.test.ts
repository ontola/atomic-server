import { queryObjects } from 'node:v8';
import { expect, it, vi } from 'vitest';
import { Store, StoreEvents } from './store.js';
import { Resource } from './resource.js';
import { core } from './ontologies/core.js';
import { enableLoro, LoroLoader } from './loro-loader.js';

const subject = 'atomic:note';

it('imports a live update once, retaining the doc and publishing the changed state', async () => {
  await enableLoro();
  const store = new Store();
  const source = new LoroLoader.Loro.LoroDoc();
  const props = source.getMap('properties');
  props.set(core.properties.name, 'first');
  source.commit();
  store.applyIncoming({
    subject,
    source: 'ws-pending-get',
    loroBytes: source.export({ mode: 'snapshot' }),
    replaceLoroDocsFromRemote: true,
  });
  const resource = store.resources.get(subject)!;
  const before = store.getResourceSnapshot(subject);
  const doc = resource.getLoroDoc()!;
  const exports = vi.spyOn(doc, 'export');
  const imports = vi.spyOn(doc, 'import');
  const from = source.version();
  props.set(core.properties.name, 'second');
  source.commit();
  const updated = vi.fn();
  store.on(StoreEvents.ResourceUpdated, updated);
  store.applyIncoming({
    subject,
    source: 'ws-sub-push',
    loroBytes: source.export({ mode: 'update', from }),
    commitId: 'atomic:commit:c',
  });
  expect(resource.get(core.properties.name)).toBe('second');
  expect(resource.getLoroDoc()).toBe(doc);
  expect(exports).not.toHaveBeenCalled();
  expect(imports).toHaveBeenCalledTimes(1);
  expect(updated).toHaveBeenCalledTimes(1);
  const after = store.getResourceSnapshot(subject);
  expect(after).not.toBe(before);
  expect(store.getResourceSnapshot(subject)).toBe(after);
});

it('ties snapshot identity to the live resource across eviction and reload', () => {
  const store = new Store();
  store.addResource(new Resource(subject));
  const before = store.getResourceSnapshot(subject);
  store.evictResource(subject, false);
  const next = new Resource(subject);
  store.addResource(next);
  const after = store.getResourceSnapshot(subject);
  expect(after.resource).toBe(next);
  expect(after.resource).not.toBe(before.resource);
});

it('counts debounced saves once per subject including outbox overlap', () => {
  const store = new Store();
  const resource = new Resource(subject);
  store.addResource(resource);
  const a = store.createSaveScheduler(resource);
  const b = store.createSaveScheduler(resource);
  a.schedule(20000);
  b.schedule(20000);

  try {
    expect(store.getSyncStatus().pendingDirtyCount).toBe(1);
    store.outbox.markDirty(subject);
    expect(store.getSyncStatus().pendingDirtyCount).toBe(1);
  } finally {
    a.cancel();
    b.cancel();
  }

  expect(store.getSyncStatus().pendingDirtyCount).toBe(1);
  expect(store.getSyncStatus().syncInProgress).toBe(false);
});

it('does not build a JSON view for snapshot writes', async () => {
  await enableLoro();
  const resource = new Resource(subject);
  resource.setStore(new Store());
  expect(resource.toClientDbRow()).toBeNull();
  expect(resource.toClientDbRow({ allowEmpty: true })?.kind).toBe('loro');
  await resource.set(core.properties.name, 'saved', false);
  const serialize = vi.spyOn(resource, 'toObject');
  expect(resource.toClientDbRow()?.kind).toBe('loro');
  expect(serialize).not.toHaveBeenCalled();
});

it('releases evicted resources even after a snapshot read', async () => {
  const store = new Store();
  const before = queryObjects(Resource, { format: 'count' });

  function navigate() {
    for (let i = 0; i < 100; i++) {
      const key = 'atomic:evict-' + i;
      const resource = new Resource(key);
      resource.applyHydratedValues([[core.properties.name, 'temporary']]);
      store.addResource(resource);
      store.getResourceSnapshot(key);
      store.evictResource(key, false);
    }
  }

  navigate();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(queryObjects(Resource, { format: 'count' })).toBeLessThanOrEqual(
    before,
  );
  expect(store.resources.has('atomic:evict-0')).toBe(false);
});
