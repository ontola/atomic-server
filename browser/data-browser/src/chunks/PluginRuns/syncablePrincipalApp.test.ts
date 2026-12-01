import { resolveSyncableSchema } from './syncableSchema';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import {
  core,
  server,
  dataBrowser,
  collections,
  AtomicError,
  ErrorType,
  LoroLoader,
  findSchema,
  ensureSchema,
  pluginSchema,
  perfReset,
  perfSnapshot,
  type Store,
  type JSONValue,
} from '@tomic/lib';
import { fakeSchemaStore } from '../../../../lib/src/test-schema-store.js';
import { testStore } from '../../../../lib/src/test-store.js';
import { Resource as HostResource } from '../../../../lib/src/resource.js';
import { LoroLoader as HostLoroLoader } from '../../../../lib/src/loro-loader.js';
import {
  ensureSyncablePlatform,
  findSyncablePlatform,
  platformLocalId,
  syncablePlatformSchema,
} from './syncablePlatform';
import { syncableHierarchySchema } from './syncableHierarchy';
import {
  sourceKey,
  sourceConfigFingerprint,
  type SyncablePrincipal,
} from './builtinSyncIdentity.js';
import { resolveBuiltinApp } from '../AppPage/builtinApp';
import {
  ensureSyncablePrincipalApp,
  listSyncablePrincipalApps,
  findRegisteredSyncablePrincipalApp,
} from './syncablePrincipalApp';

beforeAll(() => {
  (LoroLoader as unknown as { _Loro: unknown })._Loro = createRequire(
    import.meta.url,
  )('loro-crdt');
  (HostLoroLoader as unknown as { _Loro: unknown })._Loro = createRequire(
    import.meta.url,
  )('loro-crdt');
});

const drive = 'atomic:drive';
const scope = {
  drive,
  proxyOrigin: 'https://proxy.example',
  platform: 'calendar-service',
};
const principal: SyncablePrincipal = {
  kind: 'authenticated',
  namespace: 'https://api.example/users',
  subject: 7,
};
const connectionId = 'a'.repeat(43);

async function fixture() {
  const f = fakeSchemaStore();
  const originalDrive = f.resources.get('drive')!;
  const originalOntology = f.resources.get('drive-ontology')!;
  f.resources.delete('drive');
  f.resources.delete('drive-ontology');
  f.resources.set(drive, {
    ...originalDrive,
    [server.properties.defaultOntology]: 'atomic:drive-ontology',
  });
  f.resources.set('atomic:drive-ontology', {
    ...originalOntology,
    [core.properties.parent]: drive,
  });
  f.resources.set(core.properties.name, {
    [core.properties.isA]: [core.classes.property],
    [core.properties.datatype]: 'https://atomicdata.dev/datatypes/string',
    [core.properties.shortname]: 'name',
  });
  const originalGet = f.store.getResource.bind(f.store);
  const originalNew = f.store.newResource.bind(f.store);
  const cache = new Map<string, Awaited<ReturnType<typeof originalGet>>>();
  const persisted = new Set(f.resources.keys());
  const pendingDestroys = new Set<string>();
  const legacyQueryMembers = new Set<string>();
  const actor = {
    current: 'actor',
    server: 'http://localhost:9988',
    denied: new Set<string>(),
    beforeSet: undefined as undefined | (() => void),
    afterSave: undefined as undefined | ((subject: string) => void),
  };

  const wrap = async (subject: string) => {
    if (!cache.has(subject)) {
      const row = await originalGet(subject);
      const set = row.set.bind(row);
      const updated = {
        ...row,
        canWrite: async () => [!actor.denied.has(subject), undefined],
        set: async (
          property: string,
          value: JSONValue,
          _validate?: boolean,
          _datatype?: unknown,
          guard?: () => void,
        ) => {
          actor.beforeSet?.();
          guard?.();

          return set(property, value);
        },
        save: async () => {
          const own = f.resources.get(subject)!;
          const duplicate = [...f.resources].find(
            ([key, props]) =>
              persisted.has(key) &&
              key !== subject &&
              props[core.properties.parent] === own[core.properties.parent] &&
              own[core.properties.localId] &&
              props[core.properties.localId] === own[core.properties.localId],
          );
          if (duplicate) throw new Error('localId already exists');
          persisted.add(subject);
          actor.afterSave?.(subject);
        },
      };
      cache.set(subject, updated);
    }

    return cache.get(subject)!;
  };

  f.store.getResource = wrap;

  f.store.newResource = async opts => {
    const row = await originalNew(opts);
    const subject = row.subject.replace('local:', 'atomic:');
    const properties = f.resources.get(row.subject)!;
    f.resources.delete(row.subject);
    f.resources.set(subject, properties);

    return wrap(subject);
  };

  const beneath = (subject: string) => {
    const seen = new Set<string>();
    let current: unknown = subject;

    while (typeof current === 'string' && !seen.has(current)) {
      if (current === drive) return true;
      seen.add(current);
      current = f.resources.get(current)?.[core.properties.parent];
    }

    return false;
  };

  const trashed = (subject: string) => {
    const trash = f.resources.get(drive)?.[dataBrowser.properties.trashFolder];
    const seen = new Set<string>();
    let current: unknown = subject;

    while (typeof current === 'string' && !seen.has(current)) {
      if (current === trash) return true;
      if (current === drive) return false;
      seen.add(current);
      current = f.resources.get(current)?.[core.properties.parent];
    }

    return false;
  };

  const query = vi.fn(async (url: string) => {
    const u = new URL(url);
    const p = u.searchParams.get('property')!;
    const value = u.searchParams.get('value');
    const members = [...f.resources]
      .filter(
        ([s, values]) =>
          persisted.has(s) &&
          (u.searchParams.get('include_trashed') === 'true' || !trashed(s)) &&
          (beneath(s) || legacyQueryMembers.has(s)) &&
          (value === null
            ? values[p] !== undefined
            : Array.isArray(values[p])
              ? values[p].includes(value)
              : values[p] === value),
      )
      .map(([s]) => s);

    return {
      error: undefined,
      getLoroDoc: () => ({}),
      get: (field: string) =>
        field === collections.properties.totalMembers
          ? members.length
          : field === collections.properties.members
            ? members
            : undefined,
    };
  });
  const readServerSnapshot = vi.fn(async (subject: string) => {
    const values = f.resources.get(subject);
    if (!values || !persisted.has(subject))
      throw new AtomicError('No such resource', ErrorType.NotFound);

    return structuredClone(values);
  });
  Object.assign(f.store, {
    getAgent: () => ({ subject: actor.current }),
    getServerUrl: () => actor.server,
    fetchResourceFromServer: query,
    readServerSnapshot,
    hasPendingDestroy: (subject: string) => pendingDestroys.has(subject),
  });
  const store = f.store as unknown as Store;
  const setup = await ensureSyncablePlatform(store, {
    ...scope,
    name: 'Calendar',
  });
  const h = await ensureSchema(store, drive, syncableHierarchySchema());
  const p = await resolveSyncableSchema(store, drive, syncablePlatformSchema());
  const app = await findSchema(store, drive, pluginSchema());

  const add = async (
    identity: SyncablePrincipal = principal,
    name = 'Person',
  ) => {
    const key = sourceKey({ ...scope, principal: identity, kind: 'principal' });
    const row = await store.newResource({
      parent: setup,
      isA: [dataBrowser.classes.table, h.classes['syncable-principal']],
      propVals: {
        [core.properties.name]: name,
        [core.properties.localId]: 'retained-' + name,
        [h.properties['syncable-node-kind']]: 'principal',
        [h.properties['syncable-source-key']]: key,
        [h.properties['syncable-source-config']]: {
          version: 2,
          proxyOrigin: scope.proxyOrigin,
          platform: scope.platform,
          principal: identity,
          ...(identity.kind === 'authenticated' ? { connectionId } : {}),
        } as unknown as JSONValue,
        [core.properties.classtype]: dataBrowser.classes.table,
        [dataBrowser.properties.tableViews]: ['existing-view'],
      },
    });
    await row.save();

    return row;
  };

  const promote = (
    subject: string,
    identity: SyncablePrincipal = principal,
    extra = {},
  ) =>
    ensureSyncablePrincipalApp(store, {
      ...scope,
      setup,
      subject,
      principal: identity,
      providerName: 'Calendar',
      assertCurrent: () => {},
      ...extra,
    });

  return {
    ...f,
    store,
    setup,
    h,
    p: p.properties!,
    app,
    add,
    promote,
    actor,
    query,
    readServerSnapshot,
    pendingDestroys,
    persisted,
    legacyQueryMembers,
  };
}

async function resourceFixture() {
  const f = await fixture();
  const existing = await f.add();
  const host = await testStore({ serverUrl: f.actor.server, connect: false });

  for (const [subject, values] of f.resources) {
    const row = new HostResource(subject);
    row.applyHydratedValues(Object.entries(values));
    host.store.addResource(row);
    vi.spyOn(row, 'canWrite').mockResolvedValue([true, undefined]);
  }

  const vocabulary = [
    'default_base_models',
    'default_store',
    'vocabularies',
  ].flatMap(
    file =>
      JSON.parse(
        readFileSync(
          new URL(`../../../../../lib/defaults/${file}.json`, import.meta.url),
          'utf8',
        ),
      ) as Array<Record<string, JSONValue>>,
  );

  for (const { '@id': subject, ...values } of vocabulary) {
    const definition = new HostResource(subject as string);
    definition.applyHydratedValues(Object.entries(values));
    host.store.addResource(definition);
  }

  vi.spyOn(host.store, 'findByLocalId').mockImplementation(
    async (_drive, parent, id) =>
      [...host.store.resources.values()].find(
        row =>
          row.get(core.properties.parent) === parent &&
          row.get(core.properties.localId) === id,
      ),
  );
  vi.spyOn(host.store, 'fetchResourceFromServer').mockImplementation(
    f.query as never,
  );
  const row = await host.store.getResource(existing.subject);

  return { f, host, row };
}

describe('one native Syncables App per typed principal', () => {
  it('keeps the generic guard rejection when diagnostic logging throws', async () => {
    const f = await fixture();
    const row = await f.add();

    f.actor.beforeSet = () => {
      f.actor.beforeSet = undefined;
      f.resources.get(row.subject)![core.properties.parent] = 'foreign:parent';
    };

    const info = vi.spyOn(console, 'info').mockImplementation(() => {
      throw new Error('Broken diagnostic logger');
    });

    try {
      await expect(f.promote(row.subject)).rejects.toThrow(
        'The principal App source or destination changed; reopen it',
      );
    } finally {
      info.mockRestore();
    }
  });

  it.each(['check', 'write', 'repin'] as const)(
    'reports only semantic changed-field names at %s rejection',
    async boundary => {
      const f = await fixture();
      const row = await f.add();
      const secret = 'PRIVATE_CHANGED_SOURCE_VALUE';

      const change = () => {
        f.resources.get(row.subject)![f.h.properties['syncable-source-key']] =
          secret;
      };

      if (boundary === 'repin') {
        f.actor.afterSave = subject => {
          if (subject !== row.subject) return;
          f.actor.afterSave = undefined;
          change();
        };
      } else {
        f.actor.beforeSet = () => {
          f.actor.beforeSet = undefined;
          if (boundary === 'write') queueMicrotask(change);
          else change();
        };
      }

      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      perfReset();

      try {
        await expect(f.promote(row.subject)).rejects.toThrow(
          boundary === 'write'
            ? 'The principal changed during installation'
            : 'The principal App source or destination changed; reopen it',
        );
        const calls = info.mock.calls.filter(
          ([name]) => name === 'syncable.principal.source-changed',
        );
        expect(calls).toHaveLength(1);
        const serialized = calls[0][1] as string;
        const detail = {
          phase: boundary === 'write' ? 'write' : 'check',
          role: 'principal',
          fields: ['syncable-source-key'],
        };
        expect(JSON.parse(serialized)).toEqual(detail);
        expect(
          perfSnapshot()
            .events.filter(
              event => event.name === 'syncable.principal.source-changed',
            )
            .map(event => event.p),
        ).toEqual([detail]);
        for (const forbidden of [
          secret,
          row.subject,
          scope.proxyOrigin,
          principal.namespace,
          f.h.properties['syncable-source-key'],
        ])
          expect(serialized).not.toContain(forbidden);
      } finally {
        info.mockRestore();
        perfReset();
      }
    },
  );

  it('preserves view initialization during actual Resource validation and signed Store saves', async () => {
    const { f, host, row } = await resourceFixture();
    const originalKey = row.get(f.h.properties['syncable-source-key']);
    const originalConfig = row.get(f.h.properties['syncable-source-config']);
    vi.mocked(host.store.getProperty).mockRestore();
    const validate = host.store.getProperty.bind(host.store);
    let initialized = false;
    vi.spyOn(host.store, 'getProperty').mockImplementationOnce(
      async property => {
        initialized = true;
        await row.set(
          dataBrowser.properties.tableViews,
          ['existing-view', 'new-view'],
          false,
        );
        await row.set(
          dataBrowser.properties.tableDefaultView,
          'new-view',
          false,
        );

        return validate(property);
      },
    );
    expect(
      await ensureSyncablePrincipalApp(host.store, {
        ...scope,
        setup: f.setup,
        subject: row.subject,
        principal,
        providerName: 'Calendar',
        assertCurrent: () => {},
      }),
    ).toBe(row.subject);
    await host.store.syncDirtyResources();
    expect(initialized).toBe(true);
    expect(row.hasLoroDoc()).toBe(true);
    expect(row.get(dataBrowser.properties.tableViews)).toEqual([
      'existing-view',
      'new-view',
    ]);
    expect(row.get(dataBrowser.properties.tableDefaultView)).toBe('new-view');
    expect(row.get(f.h.properties['syncable-source-key'])).toBe(originalKey);
    expect(row.get(f.h.properties['syncable-source-config'])).toEqual(
      originalConfig,
    );
    expect(row.get(core.properties.parent)).toBe(drive);
    expect(row.get(core.properties.isA)).toContain(f.app.classes!.app);
    expect(host.posted.length).toBeGreaterThan(0);
  });

  it.each(['creator', 'foreign'] as const)(
    'checks delayed claim WRITE hydration against the pinned creator grant: %s',
    async writer => {
      const { f, host, row } = await resourceFixture();
      vi.mocked(host.store.getProperty).mockRestore();
      const validate = host.store.getProperty.bind(host.store);
      let hydrated = false;
      let claimSubject: string | undefined;
      vi.spyOn(host.store, 'getProperty').mockImplementation(async property => {
        if (!hydrated && property === f.p['builtin-app']) {
          const claim = [...host.store.resources.values()].find(resource =>
            String(resource.get(core.properties.localId)).startsWith(
              'syncables:principal-app:',
            ),
          );
          expect(claim).toBeDefined();
          claimSubject = claim!.subject;
          expect(
            host.posted.some(commit => commit.subject === claimSubject),
          ).toBe(true);
          // The server adds the genesis signer to WRITE. Its authoritative
          // materialization can arrive after the create acknowledgement.
          claim!.applyHydratedValues([
            [
              core.properties.write,
              [writer === 'creator' ? host.agentDID : 'foreign:actor'],
            ],
          ]);
          hydrated = true;
        }

        return validate(property);
      });

      const promoting = ensureSyncablePrincipalApp(host.store, {
        ...scope,
        setup: f.setup,
        subject: row.subject,
        principal,
        providerName: 'Calendar',
        assertCurrent: () => {},
      });

      if (writer === 'foreign') {
        await expect(promoting).rejects.toThrow(
          'The principal App source or destination changed; reopen it',
        );
        expect(row.get(core.properties.parent)).toBe(f.setup);
        expect(row.get(core.properties.isA)).not.toContain(f.app.classes!.app);
      } else {
        await expect(promoting).resolves.toBe(row.subject);
        expect(row.get(core.properties.parent)).toBe(drive);
        expect(row.get(core.properties.isA)).toContain(f.app.classes!.app);
      }

      expect(hydrated).toBe(true);
      const genesis = host.posted.find(
        commit => commit.subject === claimSubject && commit.isGenesis,
      );
      expect(genesis?.loroUpdate).toBeDefined();
      const signedClaim = new HostLoroLoader.Loro.LoroDoc();
      signedClaim.import(genesis!.loroUpdate!);
      expect(
        signedClaim.getMap('properties').toJSON()[core.properties.write],
      ).toEqual([host.agentDID]);
      const claim = host.store.resources.get(claimSubject!)!;
      expect(claim.get(core.properties.write)).toEqual([
        writer === 'creator' ? host.agentDID : 'foreign:actor',
      ]);
    },
  );

  it('still rejects a changed WRITE grant on a reused registration claim', async () => {
    const f = await fixture();
    const row = await f.add();
    await f.promote(row.subject);
    const claim = [...f.resources.values()].find(
      values => values[f.p['syncable-principal-app-key']],
    )!;
    const source = structuredClone(
      row.get(f.h.properties['syncable-source-config']),
    );

    f.actor.beforeSet = () => {
      f.actor.beforeSet = undefined;
      claim[core.properties.write] = ['foreign:actor'];
    };

    await expect(
      f.promote(row.subject, principal, { connectionId: 'b'.repeat(43) }),
    ).rejects.toThrow(
      'The principal App source or destination changed; reopen it',
    );
    expect(row.get(f.h.properties['syncable-source-config'])).toEqual(source);
    expect(claim[core.properties.write]).toEqual(['foreign:actor']);
  });

  it.each<[string, JSONValue]>([
    [dataBrowser.properties.tableViews, ['existing-view', 'new-view']],
    [dataBrowser.properties.tableDefaultView, 'new-view'],
  ])(
    'preserves concurrent view initialization at the mutation boundary: %s',
    async (property, value) => {
      const f = await fixture();
      const row = await f.add();
      const original = structuredClone(f.resources.get(row.subject)!);
      let changed = false;

      f.actor.beforeSet = () => {
        f.actor.beforeSet = undefined;
        f.resources.get(row.subject)![property] = Array.isArray(value)
          ? [...value]
          : value;
        changed = true;
      };

      expect(await f.promote(row.subject)).toBe(row.subject);
      expect(changed).toBe(true);
      expect(row.get(property)).toEqual(value);
      for (const field of [
        core.properties.localId,
        core.properties.read,
        core.properties.write,
        core.properties.classtype,
        f.h.properties['syncable-source-key'],
        f.h.properties['syncable-source-config'],
      ])
        expect(row.get(field)).toEqual(original[field]);
      expect(row.get(core.properties.parent)).toBe(drive);
      expect(row.get(core.properties.isA)).toContain(f.app.classes!.app);
    },
  );

  it.each([
    'parent',
    'read',
    'write',
    'source',
    'config',
    'class',
    'app-data',
    'session',
  ])(
    'still rejects a concurrent %s change at the mutation boundary',
    async field => {
      const f = await fixture();
      const row = await f.add();
      const own = f.resources.get(row.subject)!;

      f.actor.beforeSet = () => {
        f.actor.beforeSet = undefined;

        if (field === 'session') {
          f.actor.current = 'other-actor';

          return;
        }

        const property = {
          parent: core.properties.parent,
          read: core.properties.read,
          write: core.properties.write,
          source: f.h.properties['syncable-source-key'],
          config: f.h.properties['syncable-source-config'],
          class: core.properties.isA,
          'app-data': f.app.properties!['app-data'],
        }[field]!;
        own[property] = ['read', 'write', 'class'].includes(field)
          ? ['foreign:subject']
          : 'foreign:subject';
      };

      await expect(f.promote(row.subject)).rejects.toThrow(/changed/);
      expect(row.get(core.properties.isA)).not.toContain(f.app.classes!.app);
      expect(row.get(core.properties.parent)).not.toBe(drive);
    },
  );

  it('promotes in place and preserves children, IDs, views and source identity', async () => {
    const f = await fixture();
    const row = await f.add();
    f.resources.set('atomic:records', {
      [core.properties.parent]: row.subject,
      [core.properties.name]: 'Saved rows',
    });
    f.resources.get(f.setup)![f.p['syncable-api-document']] = {
      openapi: '3.0.0',
    };
    f.resources.get(f.setup)![f.p['syncable-api-selection']] = { saved: true };
    const before = { ...f.resources.get(row.subject)! };
    expect(await f.promote(row.subject)).toBe(row.subject);
    const saved = f.resources.get(row.subject)!;
    for (const field of [
      core.properties.localId,
      core.properties.classtype,
      dataBrowser.properties.tableViews,
      f.h.properties['syncable-source-key'],
      f.h.properties['syncable-source-config'],
    ])
      expect(saved[field]).toEqual(before[field]);
    expect(saved[core.properties.parent]).toBe(drive);
    expect(saved[core.properties.isA]).toEqual(
      expect.arrayContaining([
        dataBrowser.classes.table,
        f.h.classes['syncable-principal'],
        f.app.classes!.app,
      ]),
    );
    expect(saved[f.app.properties!['app-data']]).toBe(row.subject);
    expect(saved[f.p['syncable-api-document']]).toEqual({ openapi: '3.0.0' });
    expect(saved[f.p['syncable-api-selection']]).toEqual({ saved: true });
    expect(saved[core.properties.name]).toBe('Calendar · Person');
    const snapshot = JSON.stringify([...f.resources]);
    expect(await resolveBuiltinApp(f.store, drive, row.subject)).toEqual({
      kind: 'syncables',
      table: row.subject,
      principal: true,
    });
    expect(JSON.stringify([...f.resources])).toBe(snapshot);
    expect(f.resources.get('atomic:records')![core.properties.parent]).toBe(
      row.subject,
    );
    expect(await listSyncablePrincipalApps(f.store, scope)).toEqual([
      {
        subject: row.subject,
        name: 'Calendar · Person',
        principal,
        connectionId,
      },
    ]);
  });
  it('reuses after renaming, moving, losing the index and a new verified slot', async () => {
    const f = await fixture();
    const row = await f.add();
    await f.promote(row.subject);
    f.resources.set('atomic:folder', { [core.properties.parent]: drive });
    await row.set(core.properties.parent, 'atomic:folder');
    await row.set(core.properties.name, 'My account');
    await row.set(dataBrowser.properties.icon, 'chosen-icon');
    f.resources.get(drive)![f.p['syncable-principal-app-index']] = {};
    const size = f.resources.size;
    expect(
      await f.promote(row.subject, principal, { connectionId: 'b'.repeat(43) }),
    ).toBe(row.subject);
    expect(f.resources.size).toBe(size);
    expect(row.get(core.properties.parent)).toBe('atomic:folder');
    expect(row.get(core.properties.name)).toBe('My account');
    expect(row.get(dataBrowser.properties.icon)).toBe('chosen-icon');
    expect(
      (
        await findRegisteredSyncablePrincipalApp(f.store, {
          ...scope,
          principal,
        })
      )?.connectionId,
    ).toBe('b'.repeat(43));
  });
  it('keeps typed identities, client contexts and Public separate', async () => {
    const f = await fixture();
    const identities: SyncablePrincipal[] = [
      principal,
      { ...principal, subject: '7' },
      { ...principal, clientContext: 'other-client' },
      { kind: 'public' },
    ];
    const subjects = [];

    for (const [i, identity] of identities.entries()) {
      const row = await f.add(identity, 'Person' + i);
      subjects.push(await f.promote(row.subject, identity));
    }

    expect(new Set(subjects).size).toBe(4);
    expect(await listSyncablePrincipalApps(f.store, scope)).toHaveLength(4);
  });
  it('serializes repeated promotion without duplicate registrations', async () => {
    const f = await fixture();
    const row = await f.add();
    expect(
      await Promise.all([f.promote(row.subject), f.promote(row.subject)]),
    ).toEqual([row.subject, row.subject]);
    expect(
      [...f.resources.values()].filter(
        v => v[f.p['syncable-principal-app-key']],
      ),
    ).toHaveLength(1);
  });
  it('reinstalls Public after the server confirms the prior App was deleted', async () => {
    const f = await fixture();
    const publicIdentity = { kind: 'public' } as const;
    const old = await f.add(publicIdentity, 'Public');
    const account = await f.add();
    await f.promote(old.subject, publicIdentity);
    await f.promote(account.subject);
    const targetProperty = f.p['syncable-principal-app-target'];
    const [oldClaim, registration] = [...f.resources].find(
      ([, values]) => values[targetProperty] === old.subject,
    )!;
    const localId = registration[core.properties.localId];
    f.resources.delete(old.subject);
    f.persisted.delete(old.subject);

    const current = await f.add(publicIdentity, 'Public');
    await expect(f.promote(current.subject, publicIdentity)).resolves.toBe(
      current.subject,
    );
    await expect(f.promote(current.subject, publicIdentity)).resolves.toBe(
      current.subject,
    );
    expect(f.readServerSnapshot).toHaveBeenCalledWith(old.subject);
    expect(f.resources.get(oldClaim)).toMatchObject({
      [targetProperty]: old.subject,
    });
    expect(f.resources.get(oldClaim)?.[core.properties.localId]).not.toBe(
      localId,
    );
    const active = [...f.resources.values()].filter(
      values => values[core.properties.localId] === localId,
    );
    expect(active).toHaveLength(1);
    expect(active[0][targetProperty]).toBe(current.subject);
    expect(
      await findRegisteredSyncablePrincipalApp(f.store, {
        ...scope,
        principal: publicIdentity,
      }),
    ).toMatchObject({ subject: current.subject });
    expect(
      await findRegisteredSyncablePrincipalApp(f.store, {
        ...scope,
        principal,
      }),
    ).toMatchObject({ subject: account.subject });
  });
  it.each(['live', 'unauthorized', 'offline', 'pending destroy'] as const)(
    'keeps the registration when its former target is %s',
    async state => {
      const f = await fixture();
      const publicIdentity = { kind: 'public' } as const;
      const old = await f.add(publicIdentity, 'Old Public');
      await f.promote(old.subject, publicIdentity);
      // Hide the old App from queries for this drive. Only an authoritative
      // Not Found on its subject can distinguish deletion from a move.
      await old.set(core.properties.parent, 'atomic:other-drive');
      const read = f.readServerSnapshot.getMockImplementation()!;
      f.readServerSnapshot.mockImplementation(async subject => {
        if (subject === old.subject && state === 'unauthorized')
          throw new AtomicError('Unauthorized', ErrorType.Unauthorized);
        if (subject === old.subject && state === 'offline')
          throw new Error('Network unavailable');

        return read(subject);
      });

      if (state === 'pending destroy') {
        f.resources.delete(old.subject);
        f.persisted.delete(old.subject);
        f.pendingDestroys.add(old.subject);
      }

      const current = await f.add(publicIdentity, 'Public');
      const before = structuredClone([...f.resources]);
      await expect(
        f.promote(current.subject, publicIdentity),
      ).rejects.toThrow();
      expect([...f.resources]).toEqual(before);
    },
  );
  it('keeps the old registration if a second candidate appears during deletion verification', async () => {
    const f = await fixture();
    const publicIdentity = { kind: 'public' } as const;
    const old = await f.add(publicIdentity, 'Old Public');
    await f.promote(old.subject, publicIdentity);
    const targetProperty = f.p['syncable-principal-app-target'];
    const [oldClaim, registration] = [...f.resources].find(
      ([, values]) => values[targetProperty] === old.subject,
    )!;
    f.resources.delete(old.subject);
    f.persisted.delete(old.subject);
    const current = await f.add(publicIdentity, 'Public');
    const read = f.readServerSnapshot.getMockImplementation()!;
    f.readServerSnapshot.mockImplementationOnce(async subject => {
      await f.add(publicIdentity, 'Other Public');

      return read(subject);
    });

    await expect(f.promote(current.subject, publicIdentity)).rejects.toThrow(
      'conflicting',
    );
    expect(f.resources.get(oldClaim)).toEqual(registration);
    expect(current.get(core.properties.parent)).toBe(f.setup);
  });
  it('rejects conflicting sources without promoting or deleting either', async () => {
    const f = await fixture();
    const first = await f.add(principal, 'One');
    const second = await f.add(principal, 'Two');
    const before = JSON.stringify([...f.resources]);
    await expect(f.promote(first.subject)).rejects.toThrow('conflicting');
    expect(JSON.stringify([...f.resources])).toBe(before);
    expect(f.resources.has(second.subject)).toBe(true);
  });
  it.each(['principal', 'source', 'outside', 'permission', 'session'])(
    'rejects %s changes',
    async attack => {
      const f = await fixture();
      const row = await f.add();
      if (attack === 'source')
        await row.set(f.h.properties['syncable-source-key'], 'forged');
      if (attack === 'outside')
        await row.set(core.properties.parent, 'another-drive');
      if (attack === 'permission') f.actor.denied.add(drive);

      if (attack === 'session')
        f.actor.beforeSet = () => {
          f.actor.current = 'another-actor';
        };

      await expect(
        f.promote(
          row.subject,
          attack === 'principal' ? { ...principal, subject: 8 } : principal,
        ),
      ).rejects.toThrow();
      expect(row.get(core.properties.isA)).not.toContain(f.app.classes!.app);
    },
  );
  it('recovers an acknowledged registration whose response was lost', async () => {
    const f = await fixture();
    const row = await f.add();

    f.actor.afterSave = subject => {
      if (
        String(f.resources.get(subject)?.[core.properties.localId]).startsWith(
          'syncables:principal-app:',
        )
      ) {
        f.actor.afterSave = undefined;
        throw new Error('Response lost after commit');
      }
    };

    expect(await f.promote(row.subject)).toBe(row.subject);
    expect(
      [...f.resources].filter(
        ([s, v]) => f.persisted.has(s) && v[f.p['syncable-principal-app-key']],
      ),
    ).toHaveLength(1);
  });
  it('resumes promotion interrupted between App metadata and the parent change', async () => {
    const f = await fixture();
    const row = await f.add();

    f.actor.afterSave = subject => {
      if (
        subject === row.subject &&
        (row.get(core.properties.isA) as string[]).includes(
          f.app.classes!.app,
        ) &&
        row.get(core.properties.parent) === f.setup
      ) {
        f.actor.afterSave = undefined;
        throw new Error('Interrupted promotion');
      }
    };

    await expect(f.promote(row.subject)).rejects.toThrow('Interrupted');
    expect(row.get(core.properties.parent)).toBe(f.setup);
    expect(await f.promote(row.subject)).toBe(row.subject);
    expect(row.get(core.properties.parent)).toBe(drive);
    expect(row.get(core.properties.name)).toBe('Calendar · Person');
  });
  it('does not restore a user-removed icon or change the cached App name on reuse', async () => {
    const f = await fixture();
    const row = await f.add();
    await f.promote(row.subject);
    f.resources.get(f.setup)![dataBrowser.properties.icon] = 'provider-icon';
    await row.set(core.properties.name, 'My title');
    expect(await f.promote(row.subject)).toBe(row.subject);
    expect(row.get(core.properties.name)).toBe('My title');
    expect(row.get(dataBrowser.properties.icon)).toBeUndefined();
  });
  it('finds a moved setup after its index is lost and excludes a principal App from setup lookup', async () => {
    const f = await fixture();
    const row = await f.add();
    await f.promote(row.subject);
    f.resources.set('atomic:folder', { [core.properties.parent]: drive });
    f.resources.get(f.setup)![core.properties.parent] = 'atomic:folder';
    f.resources.get(drive)![f.p['syncable-platform-index']] = {};
    expect(await findSyncablePlatform(f.store, scope)).toBe(f.setup);
    f.resources.get(drive)![f.p['syncable-platform-index']] = {
      [platformLocalId(scope.proxyOrigin, scope.platform)]: row.subject,
    };
    expect(await findSyncablePlatform(f.store, scope)).toBe(f.setup);
  });
  it.each(['index', 'query', 'setup', 'principal', 'ontology', 'claim'])(
    'rejects poisoned external %s subjects before fetching them',
    async attack => {
      const f = await fixture();
      const row = await f.add();
      const foreign = 'https://outside.example/private';
      if (attack === 'index' || attack === 'claim')
        await f.promote(row.subject);

      if (attack === 'index') {
        const key = sourceKey({ ...scope, principal, kind: 'principal' });
        f.resources.get(drive)![f.p['syncable-principal-app-index']] = {
          [sourceConfigFingerprint(key)]: foreign,
        };
      }

      if (attack === 'ontology')
        f.resources.get(drive)![server.properties.defaultOntology] = foreign;

      if (attack === 'query') {
        const original = f.query.getMockImplementation()!;
        f.query.mockImplementation(async url => {
          if (
            new URL(url).searchParams.get('property') !==
            f.h.properties['syncable-source-key']
          )
            return original(url);

          return {
            error: undefined,
            getLoroDoc: () => ({}),
            get: (p: string) =>
              p === collections.properties.totalMembers ? 1 : [foreign],
          };
        });
      }

      if (attack === 'claim') {
        const claim = [...f.resources.values()].find(
          v => v[f.p['syncable-principal-app-key']],
        );
        claim![f.p['syncable-principal-app-target']] = foreign;
      }

      const get = vi.spyOn(f.store, 'getResource');
      const action =
        attack === 'index'
          ? findRegisteredSyncablePrincipalApp(f.store, { ...scope, principal })
          : ensureSyncablePrincipalApp(f.store, {
              ...scope,
              setup: attack === 'setup' ? foreign : f.setup,
              subject: attack === 'principal' ? foreign : row.subject,
              principal,
              providerName: 'Calendar',
              assertCurrent: () => {},
            });
      await expect(action).rejects.toThrow();
      expect(get.mock.calls.some(([subject]) => subject === foreign)).toBe(
        false,
      );
      expect(f.readServerSnapshot).not.toHaveBeenCalledWith(foreign);
    },
  );
  it('finds the same registered App through a fresh host Store with no memory index', async () => {
    const f = await fixture();
    const row = await f.add();
    await f.promote(row.subject);
    f.resources.get(drive)![f.p['syncable-principal-app-index']] = {};
    const fresh = { ...f.store, resources: new Map() } as unknown as Store;
    const size = f.resources.size;
    expect(
      await ensureSyncablePrincipalApp(fresh, {
        ...scope,
        setup: f.setup,
        subject: row.subject,
        principal,
        providerName: 'Renamed provider',
        assertCurrent: () => {},
      }),
    ).toBe(row.subject);
    expect(f.resources.size).toBe(size);
  });
  it('refuses incomplete server lookup rather than allocating another App', async () => {
    const f = await fixture();
    const row = await f.add();
    f.query.mockResolvedValue({
      error: undefined,
      getLoroDoc: () => ({}),
      get: (p: string) => (p === collections.properties.totalMembers ? 1 : []),
    });
    const before = JSON.stringify([...f.resources]);
    await expect(f.promote(row.subject)).rejects.toThrow('Incomplete');
    expect(JSON.stringify([...f.resources])).toBe(before);
  });
});

it('filters a proven foreign unstamped principal before promotion counts and App listing', async () => {
  const f = await fixture();
  const row = await f.add();
  const foreign = 'atomic:foreign-principal';
  const otherDrive = 'atomic:other-drive';
  f.resources.set(otherDrive, {
    [core.properties.isA]: [server.classes.drive],
  });
  f.resources.set(foreign, {
    ...f.resources.get(row.subject),
    [core.properties.parent]: otherDrive,
  });
  f.persisted.add(foreign);
  f.legacyQueryMembers.add(foreign);

  expect(await f.promote(row.subject)).toBe(row.subject);
  f.resources.set(foreign, {
    ...f.resources.get(row.subject),
    [core.properties.parent]: otherDrive,
    [f.app.properties!['app-data']]: foreign,
  });
  expect(
    (await listSyncablePrincipalApps(f.store, scope)).map(ref => ref.subject),
  ).toEqual([row.subject]);
  expect(f.resources.get(foreign)![core.properties.parent]).toBe(otherDrive);
});

it('does not infer principal installation absence from unproven query-member ancestry', async () => {
  const f = await fixture();
  const row = await f.add();
  const unknown = 'atomic:unknown-principal';
  f.resources.set(unknown, {
    ...f.resources.get(row.subject),
    [core.properties.parent]: 'atomic:missing-parent',
  });
  f.persisted.add(unknown);
  f.legacyQueryMembers.add(unknown);
  await expect(f.promote(row.subject)).rejects.toThrow('ancestry');
  expect(f.resources.get(row.subject)![core.properties.isA]).not.toContain(
    f.app.classes!.app,
  );
  await expect(listSyncablePrincipalApps(f.store, scope)).rejects.toThrow(
    'ancestry',
  );
});

it('does not lift a principal from a trashed manager or mutate installation metadata', async () => {
  const f = await fixture();
  const row = await f.add();
  f.resources.get(drive)![dataBrowser.properties.trashFolder] = 'atomic:trash';
  f.resources.set('atomic:trash', { [core.properties.parent]: drive });
  f.resources.get(f.setup)![core.properties.parent] = 'atomic:trash';
  const before = JSON.stringify([...f.resources]);
  await expect(f.promote(row.subject)).rejects.toThrow(/Restore/i);
  expect(JSON.stringify([...f.resources])).toBe(before);
});

it('detects a retained principal identity hidden by normal Trash queries before allocating an App', async () => {
  const f = await fixture();
  const row = await f.add();
  f.resources.get(drive)![dataBrowser.properties.trashFolder] = 'atomic:trash';
  f.resources.set('atomic:trash', { [core.properties.parent]: drive });
  const retained = 'atomic:retained-principal';
  f.resources.set(retained, {
    ...f.resources.get(row.subject),
    [core.properties.parent]: 'atomic:trash',
  });
  f.persisted.add(retained);
  const before = JSON.stringify([...f.resources]);
  await expect(f.promote(row.subject)).rejects.toThrow(/Restore/i);
  expect(JSON.stringify([...f.resources])).toBe(before);
  expect(
    f.query.mock.calls.some(
      ([url]) => new URL(url).searchParams.get('include_trashed') === 'true',
    ),
  ).toBe(true);
});

it('finds a retained manager without its index hint and refuses replacement allocation', async () => {
  const f = await fixture();
  f.resources.get(drive)![dataBrowser.properties.trashFolder] = 'atomic:trash';
  f.resources.set('atomic:trash', { [core.properties.parent]: drive });
  f.resources.get(f.setup)![core.properties.parent] = 'atomic:trash';
  f.resources.get(drive)![f.p['syncable-platform-index']] = {};
  const before = JSON.stringify([...f.resources]);
  const create = vi.spyOn(f.store, 'newResource');
  expect(await findSyncablePlatform(f.store, scope)).toBe(f.setup);
  await expect(
    ensureSyncablePlatform(f.store, { ...scope, name: 'Calendar' }),
  ).rejects.toThrow(/Restore/i);
  expect(create).not.toHaveBeenCalled();
  expect(JSON.stringify([...f.resources])).toBe(before);
});
