import { describe, expect, it, vi } from 'vitest';
import { Resource } from './resource.js';
import { Store } from './store.js';
import { LoroLoader } from './loro-loader.js';
import { core } from './ontologies/core.js';
import { Datatype } from './datatypes.js';

const LOCAL = 'http://atomic.localhost:9883';
const REMOTE = 'https://ontology.example.test:8443';
const BIRD = `${REMOTE}/ontology/class/bird`;
const CHARACTERISTICS = `${REMOTE}/ontology/property/characteristics`;
const FAVORITE_FOLDER = `${REMOTE}/ontology/property/favorite-folder`;

function store() {
  const instance = new Store({ serverUrl: LOCAL, connect: false });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValue(
      new Error('resource origin tests must not use the network'),
    );
  instance.injectFetch(fetch);

  return { instance, fetch };
}

function snapshot(values: Record<string, string | string[]>) {
  const { LoroDoc, LoroList } = LoroLoader.Loro;
  const doc = new LoroDoc();
  const properties = doc.getMap('properties');

  for (const [key, value] of Object.entries(values)) {
    if (Array.isArray(value)) {
      const list = properties.setContainer(key, new LoroList());
      value.forEach((item, index) => list.insert(index, item));
      doc.getMap('datatypes').set(key, 'resourceArray');
    } else {
      properties.set(key, value);
    }
  }

  return doc.export({ mode: 'snapshot' });
}

describe('origins of internal references in Loro resources', () => {
  it('resolves a remote Bird class and its property using their own HTTP origin', async () => {
    const { instance, fetch } = store();
    const bird = new Resource(BIRD);
    bird.setStore(instance);
    bird.importLoroUpdate(
      snapshot({
        [core.properties.isA]: [core.classes.class],
        [core.properties.shortname]: 'bird',
        [core.properties.requires]: [core.properties.name],
        [core.properties.recommends]: [
          'internal:/ontology/property/characteristics',
          'internal:/ontology/property/favorite-folder',
        ],
      }),
      true,
    );
    instance.addResource(bird);

    const property = new Resource(CHARACTERISTICS);
    property.setStore(instance);
    property.importLoroUpdate(
      snapshot({
        [core.properties.isA]: [core.classes.property],
        [core.properties.shortname]: 'characteristics',
        [core.properties.description]: 'Bird characteristics',
        [core.properties.datatype]: Datatype.RESOURCEARRAY,
        [core.properties.allowsOnly]: ['internal:/ontology/tag/water'],
      }),
      true,
    );
    instance.addResource(property);

    const favorite = new Resource(FAVORITE_FOLDER);
    favorite.setStore(instance);
    favorite.importLoroUpdate(
      snapshot({
        [core.properties.isA]: [core.classes.property],
        [core.properties.shortname]: 'favorite-folder',
        [core.properties.description]: 'The favorite folder',
        [core.properties.datatype]: Datatype.ATOMIC_URL,
        [core.properties.classtype]: core.classes.folder,
      }),
      true,
    );
    instance.addResource(favorite);

    expect(bird.getSubjects(core.properties.requires)).toEqual([
      core.properties.name,
    ]);
    expect(bird.getSubjects(core.properties.recommends)).toEqual([
      CHARACTERISTICS,
      FAVORITE_FOLDER,
    ]);
    const resolved = await instance.getProperty(
      bird.getSubjects(core.properties.recommends)[0],
    );
    expect(resolved.datatype).toBe(Datatype.RESOURCEARRAY);
    expect(resolved.allowsOnly).toEqual([`${REMOTE}/ontology/tag/water`]);
    const resolvedFavorite = await instance.getProperty(FAVORITE_FOLDER);
    expect(resolvedFavorite.datatype).toBe(Datatype.ATOMIC_URL);
    expect(resolvedFavorite.classType).toBe(core.classes.folder);
    expect(fetch).not.toHaveBeenCalled();
    // Resolution changes the read view, never the signed CRDT document.
    expect(
      bird.getLoroDoc()?.getMap('properties').toJSON()[
        core.properties.recommends
      ],
    ).toEqual([
      'internal:/ontology/property/characteristics',
      'internal:/ontology/property/favorite-folder',
    ]);
  });

  it.each([
    [BIRD, REMOTE],
    ['http://tenant.atomic.localhost:9883/ontology/class/bird', LOCAL],
  ])(
    'defers internal references in an unattached snapshot from %s until its Store identifies the server',
    (subject, origin) => {
      const { instance } = store();
      const resource = new Resource(subject);
      resource.importLoroUpdate(
        snapshot({
          [core.properties.parent]: 'internal:/ontology',
          [core.properties.recommends]: ['internal:tenant:/ontology'],
        }),
        true,
      );
      // Without a Store, a tenant's HTTP origin cannot yet be distinguished
      // from a separate server. Preserve the authoritative storage references.
      expect(resource.get(core.properties.parent)).toBe('internal:/ontology');
      expect(resource.getSubjects(core.properties.recommends)).toEqual([
        'internal:tenant:/ontology',
      ]);
      resource.setStore(instance);
      expect(resource.get(core.properties.parent)).toBe(`${origin}/ontology`);
      const tenant = new URL(origin);
      tenant.hostname = `tenant.${tenant.hostname}`;
      expect(resource.getSubjects(core.properties.recommends)).toEqual([
        `${tenant.origin}/ontology`,
      ]);
      expect(
        resource.getLoroDoc()?.getMap('properties').toJSON()[
          core.properties.parent
        ],
      ).toBe('internal:/ontology');
    },
  );

  it('localizes a pre-existing remote read cache when its Store is attached', () => {
    const { instance } = store();
    const resource = new Resource(BIRD);
    resource.applyHydratedValues([
      [core.properties.parent, 'internal:/ontology'],
    ]);
    resource.setStore(instance);
    expect(resource.get(core.properties.parent)).toBe(`${REMOTE}/ontology`);
  });

  it.each([
    `${REMOTE}/query?property=anything&value=internal%3A%2Fontology`,
    `${REMOTE}/ontology/class/bird?drive_hint=https%3A%2F%2Fother.test#details`,
    `${LOCAL}/ontology/class/bird?view=latest`,
  ])('uses the origin, without a path/query/fragment, of %s', subject => {
    const { instance } = store();
    const resource = new Resource(subject);
    resource.setStore(instance);
    resource.importLoroUpdate(
      snapshot({ [core.properties.parent]: 'internal:/ontology' }),
      true,
    );
    expect(resource.get(core.properties.parent)).toBe(
      `${new URL(subject).origin}/ontology`,
    );
  });

  it.each([
    'atomic:local-resource',
    'did:ad:local-resource',
    'atomic:local-resource?drive_hint=https%3A%2F%2Fother.test',
    '_new:draft',
  ])('retains the configured server fallback for %s', subject => {
    const { instance } = store();
    const resource = new Resource(subject);
    resource.setStore(instance);
    resource.importLoroUpdate(
      snapshot({ [core.properties.parent]: 'internal:/local-drive' }),
      true,
    );
    expect(resource.get(core.properties.parent)).toBe(`${LOCAL}/local-drive`);
  });

  it('keeps an unattached Atomic snapshot unresolved until it has a server', () => {
    const { instance } = store();
    const resource = new Resource('atomic:local-resource');
    resource.importLoroUpdate(
      snapshot({ [core.properties.parent]: 'internal:/local-drive' }),
      true,
    );
    expect(resource.get(core.properties.parent)).toBe('internal:/local-drive');
    resource.setStore(instance);
    expect(resource.get(core.properties.parent)).toBe(`${LOCAL}/local-drive`);
  });

  it('preserves canonical external URLs and resolves tenant references on the source host', () => {
    const { instance } = store();
    const resource = new Resource(BIRD);
    resource.setStore(instance);
    resource.importLoroUpdate(
      snapshot({
        [core.properties.parent]: 'internal:tenant:/ontology',
        [core.properties.description]: 'internal: keep this prose unchanged',
        [core.properties.recommends]: [
          core.properties.name,
          'https://another.example.test/property',
        ],
      }),
      true,
    );
    expect(resource.get(core.properties.parent)).toBe(
      'https://tenant.ontology.example.test:8443/ontology',
    );
    expect(resource.get(core.properties.description)).toBe(
      'internal: keep this prose unchanged',
    );
    expect(resource.getSubjects(core.properties.recommends)).toEqual([
      core.properties.name,
      'https://another.example.test/property',
    ]);
  });
});
