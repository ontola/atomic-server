import { describe, it, expect } from 'vitest';
import { core, Resource, Store } from '@tomic/lib';
import { bootstrap } from './bootstrap';

const PUBLIC_AGENT = 'https://atomicdata.dev/agents/publicAgent';
const PROPERTIES_CONTAINER = 'https://atomicdata.dev/properties';

/**
 * Which bundled entries are allowed to be marked `incomplete`. The marker
 * makes the store refetch the subject on first read, so anything carrying
 * content of its own must stay out of it: a client with no route to
 * atomicdata.dev would otherwise hold a resource that never becomes ready,
 * and every control gated on `isReady()` stays disabled.
 */
describe('bootstrap', () => {
  it('returns the same bundle whatever the page brought along', () => {
    const plain = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    const withPage = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    withPage.applyIncoming({
      subject: 'https://example.com/linked',
      resource: new Resource('https://example.com/linked'),
      source: 'offline-replay',
    });

    const bundled = bootstrap(plain);
    expect(bundled).toContain(PROPERTIES_CONTAINER);
    expect(bootstrap(withPage)).toEqual(bundled);
  });

  it('marks a bare container as incomplete so it does not shadow the real one', () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    bootstrap(store);

    const container = store.resources.get(PROPERTIES_CONTAINER);

    expect(container).toBeDefined();
    expect(container?.get(core.properties.incomplete)).toBe(true);
  });

  it('makes website language properties available before network access', () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    bootstrap(store);

    for (const name of [
      'language',
      'translationOf',
      'defaultLanguage',
      'languages',
    ]) {
      const property = store.resources.get(
        `https://atomicdata.dev/properties/${name}`,
      );
      expect(property, name).toBeDefined();
      expect(property?.isReady(), name).toBe(true);
      expect(property?.get(core.properties.datatype), name).toBeDefined();
    }
  });

  // Every select column and choice question writes `allowsOnly`, and a write
  // reads the Property's datatype first. Without it bundled, that read went
  // to atomicdata.dev and stalled the write for 30 seconds where the host was
  // unreachable.
  it('makes allowsOnly available before network access', () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    bootstrap(store);

    const property = store.resources.get(core.properties.allowsOnly);

    expect(property).toBeDefined();
    expect(property?.isReady()).toBe(true);
    expect(property?.get(core.properties.datatype)).toBe(
      'https://atomicdata.dev/datatypes/resourceArray',
    );
  });

  it('leaves the public agent usable without a fetch', () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    bootstrap(store);

    const publicAgent = store.resources.get(PUBLIC_AGENT);

    expect(publicAgent).toBeDefined();
    // Bundled with a description and shortname, so it is not a bare anchor —
    // the share page's "Public (anyone)" toggle reads this resource and stays
    // disabled until it is ready.
    expect(publicAgent?.get(core.properties.incomplete)).toBeUndefined();
    expect(publicAgent?.loading).toBe(false);
  });

  // atomicdata.dev bundles its own root Drive as just `read` + `classtype`.
  // On atomicdata.dev itself that stub shadowed the real Drive: a reload of
  // `/ontology/core` never fetched it, so the sidebar showed a nameless drive
  // and the breadcrumb `/ /`.
  it('refetches a classless entry on the server that hosts it', () => {
    const root = (serverUrl: string) => {
      const store = new Store({ serverUrl, connect: false });
      bootstrap(store);

      return store.resources.get(
        store.normalizeSubject('https://atomicdata.dev'),
      );
    };

    expect(
      root('https://atomicdata.dev')?.get(core.properties.incomplete),
    ).toBe(true);
    // Elsewhere it stays usable offline, as before.
    expect(
      root('https://example.com')?.get(core.properties.incomplete),
    ).toBeUndefined();
  });
});
