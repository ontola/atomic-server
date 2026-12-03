import { describe, expect, it } from 'vitest';
import { Store } from './store.js';
import { core } from './ontologies/core.js';
import { LoroLoader } from './loro-loader.js';

/**
 * A migrated drive keeps subject-valued props in the server's `internal:/…`
 * storage form, and the local database hands them back that way. A resource
 * hydrated from there is built before it has a store, so its read cache was
 * filled without the origin to resolve them against, and attaching the store
 * did not fix it: `parent` read `internal:/<table>`. A table answered by the
 * server then saw each row arrive "with another parent" and dropped it.
 */
const HOME = 'http://localhost:9883';
const TABLE = `${HOME}/01table`;
const ROW = `${TABLE}/row/bulbasaur`;
const CLASS = `${HOME}/01ontology/class/pokemon`;

describe('a resource hydrated from the local database', () => {
  it('reads internal subjects resolved against the server', async () => {
    await LoroLoader.initializeLoro();
    const store = new Store({ serverUrl: HOME, connect: false });

    store.hydrateResourceFromJsonAd(
      ROW,
      JSON.stringify({
        '@id': ROW,
        [core.properties.parent]: 'internal:/01table',
        [core.properties.isA]: ['internal:/01ontology/class/pokemon'],
        [core.properties.name]: 'Bulbasaur',
      }),
    );

    const row = store.resources.get(ROW);
    expect(row?.get(core.properties.parent)).toBe(TABLE);
    expect(row?.get(core.properties.isA)).toEqual([CLASS]);
    expect(row?.get(core.properties.name)).toBe('Bulbasaur');
  });
});
