import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { core, server, signRequest, Store } from '@tomic/react';
import type { ProxyHost } from '@helpers/proxyConnections';
import { appAgentOf } from './appAgent';
import {
  appChanges,
  handleRequest,
  isHostRequest,
  isWithinApp,
  MAX_GET_MANY,
} from './hostStore';

vi.mock('@tomic/react', async () => {
  const actual =
    await vi.importActual<typeof import('@tomic/react')>('@tomic/react');

  // Signing needs a real key and a real agent; what these tests are about is
  // which requests leave and which are refused before they do.
  return {
    ...actual,
    signRequest: vi.fn(async () => ({})),
    // Reading an importer's stored config is tested in @tomic/lib
    // (plugin-destination.test.ts); here only what `data` passes on.
    destinationTablesFor: async (
      _store: unknown,
      _drive: string,
      table: string,
    ) => (table === 'did:ad:transactions' ? DESTINATION_TABLES : undefined),
  };
});

const DESTINATION_TABLES = {
  statements: { table: 'did:ad:statements', rowClass: 'did:ad:statement' },
  closingBalances: { table: 'did:ad:balances', rowClass: 'did:ad:balance' },
};

const APP = 'did:ad:app';
const DRIVE = 'did:ad:drive';
/** Some property. */
const P = 'did:ad:p';
const PROPERTIES = 'https://atomicdata.dev/properties/';

/** Every write the host asked the server to make on the app's behalf. */
let sent: Array<Record<string, unknown>>;

beforeEach(() => {
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(init.body as string));

      return {
        ok: true,
        json: async () => ({ subject: 'did:ad:written' }),
        text: async () => '',
      } as unknown as Response;
    }),
  );
});

// Making one tells which terms this build ships with.
new Store();

/** A store with a parent chain, which is what the write rule is about. */
function fakeStore(parents: Record<string, string | undefined> = {}) {
  return {
    getAgent: () => ({ subject: 'did:ad:agent:me' }),
    getServerUrl: () => 'https://node.test',
    isUnhostedDrive: () => false,
    getProperty: async () => {
      throw new Error('This store has no properties');
    },
    isUnhostedSubject: () => false,
    resources: new Map(),
    normalizeSubject: (subject: string) => subject,
    getSyncStatus: () => ({ serverConnected: false }),
    outbox: { whenHydrated: async () => undefined, getEntry: () => undefined },
    getResource: async (subject: string) => ({
      subject,
      error: undefined,
      get: (property: string) =>
        property === core.properties.parent ? parents[subject] : undefined,
      getPropVals: () => ({ [core.properties.parent]: parents[subject] }),
      getCreatedBy: () => undefined,
      hasClasses: () => false,
    }),
    search: async () => ['did:ad:found'],
  } as unknown as Store;
}

/** A person who let the app contact `origins`, and answers `ask` about others. */
const contacting = (origins: string[], ask = async (_: string) => false) => ({
  granted: () => [],
  ask: async () => false,
  contacts: () => origins,
  askContact: ask,
  leftOut: () => undefined,
});

const req = (op: string, extra: Record<string, unknown> = {}) =>
  ({ __atomic: true as const, id: 1, op, ...extra }) as never;

describe('writing as the app', () => {
  it('uploads only under the host-selected app, ignoring frame scope arguments', async () => {
    const store = fakeStore();
    const uploadFiles = vi.fn(async () => ['did:ad:uploaded']);
    Object.assign(store, { uploadFiles });
    const file = new File(['original bytes'], 'original.txt');
    await expect(
      handleRequest(
        store,
        APP,
        DRIVE,
        req('uploadFile', {
          file,
          parent: 'did:ad:other-app',
          app: 'did:ad:other-app',
        }),
      ),
    ).resolves.toBe('did:ad:uploaded');
    expect(uploadFiles).toHaveBeenCalledExactlyOnceWith([file], APP);
    expect(sent).toEqual([]);
  });

  it('rejects uploads without a signed-in user before handing over the file', async () => {
    const store = fakeStore();
    const uploadFiles = vi.fn();
    Object.assign(store, { getAgent: () => undefined, uploadFiles });
    await expect(
      handleRequest(
        store,
        APP,
        DRIVE,
        req('uploadFile', {
          file: new File(['bytes'], 'original.txt'),
        }),
      ),
    ).rejects.toThrow('Sign in');
    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it('refuses oversized or fabricated uploads before accessing the store', async () => {
    const store = fakeStore();
    const uploadFiles = vi.fn();
    Object.assign(store, { uploadFiles });
    const large = new File([], 'large.bin');
    Object.defineProperty(large, 'size', { value: 50_000_001 });

    for (const file of [large, { name: 'fake.txt', size: 1 }]) {
      await expect(
        handleRequest(store, APP, DRIVE, req('uploadFile', { file })),
      ).rejects.toThrow();
    }

    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it('asks the server to write, rather than signing as the person', async () => {
    const store = fakeStore({ 'did:ad:mine': APP });

    await handleRequest(
      store,
      APP,
      DRIVE,
      req('save', { subject: 'did:ad:mine', propVals: { [P]: 'v' } }),
    );

    // The point of the round trip: the server holds the app's key, so the
    // commit is authored by the app and bounded by the app's rights.
    expect(sent).toEqual([
      {
        drive: DRIVE,
        app: APP,
        op: 'save',
        subject: 'did:ad:mine',
        propVals: { [P]: 'v' },
      },
    ]);
  });

  it('saves on this device, with no request, when the drive is device-only', async () => {
    const set = vi.fn();
    const save = vi.fn();
    const store = {
      ...fakeStore({ 'did:ad:mine': APP }),
      isUnhostedDrive: () => true,
      isUnhostedSubject: () => true,
      getResource: async (subject: string) => ({
        subject,
        error: undefined,
        get: (property: string) =>
          property === core.properties.parent ? APP : undefined,
        hasClasses: () => false,
        getPropVals: () => ({}),
        getCreatedBy: () => undefined,
        set,
        save,
      }),
    } as unknown as Store;

    await handleRequest(
      store,
      APP,
      DRIVE,
      req('save', { subject: 'did:ad:mine', propVals: { [P]: 'v' } }),
    );

    expect(sent).toEqual([]);
    expect(set).toHaveBeenCalledWith(P, 'v');
    expect(save).toHaveBeenCalled();
  });

  describe('a packaged plugin in a drive no server hosts', () => {
    const PERSON = 'did:ad:agent:cGVyc29u';
    const AGENT = 'did:ad:agent:cGx1Z2lu';
    const PLATFORM = 'did:ad:platform';
    const RELEASE = 'did:ad:release';

    const deviceStore = (agent = AGENT, isInstallation = true) => {
      const resources: Record<string, Record<string, unknown>> = {
        [APP]: {
          [core.properties.parent]: DRIVE,
          [core.properties.isA]: isInstallation
            ? [server.classes.installation]
            : [],
          [server.properties.pluginAgent]: agent,
          [server.properties.installationStatus]: 'active',
          [server.properties.release]: RELEASE,
        },
        [RELEASE]: {
          [core.properties.parent]: APP,
          [core.properties.isA]: [server.classes.release],
        },
        [PLATFORM]: {
          [core.properties.parent]: DRIVE,
          [core.properties.write]: [AGENT],
        },
        [DRIVE]: { [core.properties.write]: [PERSON] },
      };
      const set = vi.fn();
      const resource = (subject: string) => ({
        subject,
        error: undefined,
        title: subject,
        get: (property: string) => resources[subject]?.[property],
        hasClasses: (wanted: string) =>
          (
            resources[subject]?.[core.properties.isA] as string[] | undefined
          )?.includes(wanted) ?? false,
        canWrite: async () => [true],
        getPropVals: () => ({}),
        getCreatedBy: () => undefined,
        set,
        save: vi.fn(),
      });
      const store = {
        ...fakeStore({}),
        getAgent: () => ({ subject: PERSON }),
        isUnhostedDrive: () => true,
        isUnhostedSubject: () => true,
        getResource: async (subject: string) => resource(subject),
        newResource: async () => resource('did:ad:new'),
        uploadFiles: vi.fn(async () => ['did:ad:file']),
        localDriveSubjects: async (
          _drive: string,
          property: string,
          value: string,
        ) =>
          Object.keys(resources).filter(s => resources[s][property] === value),
      } as unknown as Store;

      return { store, set, resources };
    };

    const save = (store: Store, subject: string, propVals: object) =>
      handleRequest(store, APP, DRIVE, req('save', { subject, propVals }));

    it('writes data where a person let it, and nowhere else', async () => {
      const { store, set } = deviceStore();
      await save(store, PLATFORM, { [P]: 'v' });
      expect(set).toHaveBeenCalledWith(P, 'v');
      await expect(save(store, DRIVE, { [P]: 'v' })).rejects.toThrow(
        'may only write its own data',
      );
      expect(sent).toEqual([]);
    });

    it('changes no rights or place there', async () => {
      const { store, set } = deviceStore();
      for (const property of [
        core.properties.write,
        core.properties.read,
        'https://atomicdata.dev/properties/append',
        core.properties.parent,
      ])
        await expect(
          save(store, PLATFORM, { [property]: APP }),
        ).rejects.toThrow('outside its own data');
      await expect(
        handleRequest(
          store,
          APP,
          DRIVE,
          req('create', {
            parent: PLATFORM,
            propVals: { [core.properties.write]: [AGENT] },
          }),
        ),
      ).rejects.toThrow('outside its own data');
      expect(set).not.toHaveBeenCalled();
      // Sending the same parent back is no move.
      await save(store, PLATFORM, { [core.properties.parent]: DRIVE });
    });

    it('cannot name the person as an agent, on itself or anything else', async () => {
      const { store } = deviceStore();
      await expect(
        save(store, APP, { [server.properties.pluginAgent]: PERSON }),
      ).rejects.toThrow('what is installed');

      // Nor does it work when it is already there, or on a plain drive app.
      for (const spoofed of [
        deviceStore(PERSON).store,
        deviceStore(AGENT, false).store,
      ])
        await expect(save(spoofed, PLATFORM, { [P]: 'v' })).rejects.toThrow(
          'may only write its own data',
        );
      await expect(
        save(deviceStore(PERSON).store, DRIVE, { [P]: 'v' }),
      ).rejects.toThrow('may only write its own data');
    });

    // The same store throughout: a frame that was open before the change.
    it.each(['paused', 'revoked', 'draft', undefined])(
      'stops an open frame once its status is %s',
      async status => {
        const { store, set, resources } = deviceStore();
        const proxy = {
          origin: 'https://proxy.test',
          capability: vi.fn(),
          connections: vi.fn(),
        } as unknown as ProxyHost;
        const ask = (op: string, extra: Record<string, unknown> = {}) =>
          handleRequest(
            store,
            APP,
            DRIVE,
            req(op, extra),
            undefined,
            proxy,
            appChanges(store, DRIVE, APP),
          );
        await ask('save', { subject: APP, propVals: { [P]: 'v' } });
        await ask('proxyConnections', { platform: 'pets' });
        expect(set).toHaveBeenCalledTimes(1);

        resources[APP][server.properties.installationStatus] = status;

        for (const [op, extra] of [
          ['save', { subject: APP, propVals: { [P]: 'w' } }],
          ['save', { subject: PLATFORM, propVals: { [P]: 'w' } }],
          ['create', {}],
          ['destroy', { subject: PLATFORM }],
          ['apply', { intents: [] }],
          ['uploadFile', { file: { name: 'a', type: '', bytes: '' } }],
          ['proxyConnections', { platform: 'pets' }],
          ['proxyCapability', { platform: 'pets' }],
          ['getMarkdown', { subject: APP }],
          ['readMarkdown', { subject: APP }],
          ['setMarkdown', { subject: APP, markdown: 'x' }],
          ['importFile', { url: 'https://e.example/x' }],
        ] as const)
          await expect(ask(op, extra), op).rejects.toThrow('does not run');

        expect(set).toHaveBeenCalledTimes(1);
        expect(store.uploadFiles).not.toHaveBeenCalled();
        expect(proxy.capability).not.toHaveBeenCalled();
        expect(proxy.connections).toHaveBeenCalledTimes(1);
        await expect(
          appAgentOf(store, { drive: DRIVE, app: APP }),
        ).rejects.toThrow('does not run');
        // Its rights can still be taken back.
        expect(
          await appAgentOf(store, {
            drive: DRIVE,
            app: APP,
            evenInactive: true,
          }),
        ).toBe(AGENT);
      },
    );

    it('stops an open frame when another tab paused it', async () => {
      const { store } = deviceStore();
      await save(store, APP, { [P]: 'v' });
      // This page still says active; the database the tabs share does not.
      store.localDriveSubjects = async () => [];
      await expect(save(store, APP, { [P]: 'w' })).rejects.toThrow(
        'no longer active',
      );
    });

    it('stops an open frame once it is uninstalled', async () => {
      const { store } = deviceStore();
      const read = store.getResource;
      store.getResource = (async (subject: string) =>
        subject === APP
          ? { subject, error: new Error('gone'), get: () => undefined }
          : read.call(store, subject)) as unknown as typeof read;
      await expect(save(store, APP, { [P]: 'v' })).rejects.toThrow('gone');
    });

    it('a drive app has no Installation, so it keeps writing its own data', async () => {
      const { store, set, resources } = deviceStore(AGENT, false);
      delete resources[APP][server.properties.installationStatus];
      await save(store, APP, { [P]: 'v' });
      expect(set).toHaveBeenCalledWith(P, 'v');
    });

    it('may not change what the person installed', async () => {
      const { store, set, resources } = deviceStore();
      const write = (op: string, extra: Record<string, unknown>) =>
        handleRequest(store, APP, DRIVE, req(op, extra));

      for (const [property, value] of [
        [server.properties.release, 'did:ad:other'],
        [server.properties.releaseId, 'sha256-x'],
        [server.properties.grants, ['full-drive-access']],
        [server.properties.installationStatus, 'draft'],
        [`${PROPERTIES}readScope`, [DRIVE]],
        [`${PROPERTIES}writeScope`, [DRIVE]],
        [`${PROPERTIES}callScope`, ['a:b/c@1']],
        [core.properties.isA, []],
      ] as const) {
        await expect(save(store, APP, { [property]: value })).rejects.toThrow(
          'what is installed',
        );
        resources[APP][property] ??= ['stored'];
        await expect(
          write('save', { subject: APP, remove: [property] }),
        ).rejects.toThrow('what is installed');
      }

      for (const [op, extra] of [
        ['save', { subject: APP, remove: [core.properties.isA] }],
        ['save', { subject: RELEASE, propVals: { [P]: 'v' } }],
        ['save', { subject: RELEASE, remove: [P] }],
        ['destroy', { subject: APP }],
        ['create', { isA: [server.classes.installation] }],
        [
          'create',
          { propVals: { [core.properties.isA]: server.classes.release } },
        ],
      ] as const)
        await expect(write(op, extra), op).rejects.toThrow('what is installed');

      // Nor delete it with the drive it is in, where it may write that.
      resources[DRIVE][core.properties.write] = [PERSON, AGENT];
      await expect(write('destroy', { subject: DRIVE })).rejects.toThrow(
        'what is installed',
      );
      expect(set).not.toHaveBeenCalled();
      // Its own settings are its own, also next to a value that stays as it was.
      await save(store, APP, {
        [server.properties.config]: { a: 1 },
        [server.properties.installationStatus]: 'active',
      });
      expect(set).toHaveBeenCalled();
    });
  });

  it('removes nothing when the new value is refused', async () => {
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(init.body as string));

      return new Response('0 is below 1', { status: 400 });
    });

    await expect(
      handleRequest(
        fakeStore({ 'did:ad:mine': APP }),
        APP,
        DRIVE,
        req('save', {
          subject: 'did:ad:mine',
          propVals: { [P]: 0 },
          remove: ['q'],
        }),
      ),
    ).rejects.toThrow('0 is below 1');

    expect(sent.map(write => write.op)).toEqual(['save']);
  });

  it('sends removed properties as their own write, since save only sets', async () => {
    const store = fakeStore({ 'did:ad:mine': APP });

    await handleRequest(
      store,
      APP,
      DRIVE,
      req('save', {
        subject: 'did:ad:mine',
        propVals: { [P]: 'v' },
        remove: ['q'],
      }),
    );

    expect(sent).toEqual([
      {
        drive: DRIVE,
        app: APP,
        op: 'save',
        subject: 'did:ad:mine',
        propVals: { [P]: 'v' },
      },
      {
        drive: DRIVE,
        app: APP,
        op: 'remove',
        subject: 'did:ad:mine',
        properties: ['q'],
      },
    ]);
  });

  it('re-reads what it saved, so the app reads its own write back', async () => {
    const store = fakeStore({ 'did:ad:mine': APP });
    const order: string[] = [];
    vi.mocked(fetch).mockImplementationOnce((async () => {
      order.push('write');

      return {
        ok: true,
        json: async () => ({ subject: 'did:ad:mine' }),
      } as unknown as Response;
    }) as typeof fetch);
    Object.assign(store, {
      fetchResourceFromServer: vi.fn(async (subject: string) => {
        order.push(`reread ${subject}`);
      }),
    });

    await handleRequest(
      store,
      APP,
      DRIVE,
      req('save', { subject: 'did:ad:mine', propVals: { [P]: 'v' } }),
    );

    expect(order).toEqual(['write', 'reread did:ad:mine']);
  });

  it.each([
    ['before', 0],
    ['just after', 10],
  ])(
    'does not re-read what the socket brought %s the answer',
    async (_, delay) => {
      const store = fakeStore({ 'did:ad:mine': APP });
      const fetchResourceFromServer = vi.fn(async () => undefined);
      const listeners = new Set<() => void>();
      const held: Record<string, unknown> = { [P]: 'old', gone: 1 };

      const push = () => {
        held[P] = ['new'];
        delete held.gone;
        listeners.forEach(listener => listener());
      };

      Object.assign(store, {
        fetchResourceFromServer,
        resources: new Map([
          ['did:ad:mine', { get: (property: string) => held[property] }],
        ]),
        getSyncStatus: () => ({ serverConnected: true }),
        on: (_event: string, listener: () => void) => {
          listeners.add(listener);

          return () => listeners.delete(listener);
        },
      });
      if (delay) setTimeout(push, delay);
      else push();
      await handleRequest(
        store,
        APP,
        DRIVE,
        req('save', {
          subject: 'did:ad:mine',
          propVals: { [P]: ['new'] },
          remove: ['gone'],
        }),
      );
      expect(held).toEqual({ [P]: ['new'] });
      expect(fetchResourceFromServer).not.toHaveBeenCalled();
      expect(listeners.size).toBe(0);
    },
  );

  it('reports a landed save as saved even when the re-read fails', async () => {
    const store = fakeStore({ 'did:ad:mine': APP });
    Object.assign(store, {
      fetchResourceFromServer: vi.fn(async () => {
        throw new Error('offline');
      }),
    });

    await expect(
      handleRequest(
        store,
        APP,
        DRIVE,
        req('save', { subject: 'did:ad:mine', propVals: { [P]: 'v' } }),
      ),
    ).resolves.toEqual({ subject: 'did:ad:mine' });
  });

  it('creates under the app when given no parent', async () => {
    const store = fakeStore();

    await handleRequest(store, APP, DRIVE, req('create'));

    expect(sent[0]).toMatchObject({ op: 'create', parent: APP });
  });

  it('reaches data nested deeper inside itself', async () => {
    const store = fakeStore({
      'did:ad:deep': 'did:ad:mid',
      'did:ad:mid': APP,
    });

    await expect(isWithinApp(store, 'did:ad:deep', APP)).resolves.toBe(true);
  });

  it('refuses outside itself before anything leaves', async () => {
    const store = fakeStore({ 'did:ad:elsewhere': 'did:ad:drive' });

    await expect(
      handleRequest(
        store,
        APP,
        DRIVE,
        req('save', { subject: 'did:ad:elsewhere', propVals: { [P]: 'v' } }),
      ),
    ).rejects.toThrow(/only write its own data/);

    // Refused early so the app gets an error it can render, rather than a
    // round trip that the rights walk was always going to reject.
    expect(sent).toHaveLength(0);
  });

  it('refuses to destroy outside itself', async () => {
    const store = fakeStore({ 'did:ad:elsewhere': 'did:ad:drive' });

    await expect(
      handleRequest(
        store,
        APP,
        DRIVE,
        req('destroy', { subject: 'did:ad:elsewhere' }),
      ),
    ).rejects.toThrow(/only write its own data/);
    expect(sent).toHaveLength(0);
  });

  it('refuses to create outside itself', async () => {
    const store = fakeStore({ 'did:ad:elsewhere': 'did:ad:drive' });

    await expect(
      handleRequest(
        store,
        APP,
        DRIVE,
        req('create', { parent: 'did:ad:elsewhere' }),
      ),
    ).rejects.toThrow(/only write its own data/);
    expect(sent).toHaveLength(0);
  });

  it('does not loop forever on a parent cycle', async () => {
    const store = fakeStore({ a: 'b', b: 'a' });

    await expect(isWithinApp(store, 'a', APP)).resolves.toBe(false);
  });

  it('reads its own data on this session, without a request', async () => {
    const store = fakeStore({ 'did:ad:mine': APP });

    await expect(
      handleRequest(store, APP, DRIVE, req('get', { subject: 'did:ad:mine' })),
    ).resolves.toMatchObject({ subject: 'did:ad:mine' });
    expect(sent).toHaveLength(0);
  });

  it('sees the table it is a view of, not its own', async () => {
    const store = fakeStore();

    // The same app is its own thing on its own page and a way of looking at
    // someone else's rows on a table tab. It should not have to know which.
    const viewing = (await handleRequest(
      store,
      APP,
      DRIVE,
      req('data'),
      'did:ad:someone-elses-table',
    )) as { table: string };

    expect(viewing.table).toBe('did:ad:someone-elses-table');
  });

  it('names the other tables of a multi-class destination by their keys', async () => {
    const store = fakeStore();

    await expect(
      handleRequest(store, APP, DRIVE, req('data'), 'did:ad:transactions'),
    ).resolves.toEqual({
      table: 'did:ad:transactions',
      rowClass: undefined,
      tables: DESTINATION_TABLES,
    });
    // A single-table destination, or any other table, answers as before.
    await expect(
      handleRequest(store, APP, DRIVE, req('data'), 'did:ad:other'),
    ).resolves.toEqual({ table: 'did:ad:other', rowClass: undefined });
  });

  it('names the saved View it is the tab of', async () => {
    const store = fakeStore();
    const data = (table: string) =>
      handleRequest(
        store,
        APP,
        DRIVE,
        req('data'),
        table,
        undefined,
        undefined,
        'did:ad:view',
      );

    await expect(data('did:ad:other')).resolves.toEqual({
      table: 'did:ad:other',
      rowClass: undefined,
      view: 'did:ad:view',
    });
    // Not a tab of a saved View: nothing to name, as before.
    await expect(
      handleRequest(store, APP, DRIVE, req('data'), 'did:ad:other'),
    ).resolves.not.toHaveProperty('view');
  });

  it('names the resource it is the default view of, and nothing else', async () => {
    const store = fakeStore();

    await expect(
      handleRequest(
        store,
        APP,
        DRIVE,
        req('data'),
        undefined,
        undefined,
        undefined,
        undefined,
        'did:ad:github-platform',
      ),
    ).resolves.toEqual({ resource: 'did:ad:github-platform' });
  });

  it('refuses an operation it does not implement', async () => {
    const store = fakeStore();

    await expect(handleRequest(store, APP, DRIVE, req('sudo'))).rejects.toThrow(
      /does not do/,
    );
  });
});

describe('a document body as Markdown', () => {
  it('asks the node to replace the body as the app, then re-reads it', async () => {
    const fetchResourceFromServer = vi.fn(async () => undefined);
    const store = {
      ...fakeStore({ 'did:ad:page': APP }),
      fetchResourceFromServer,
    } as unknown as Store;

    const result = await handleRequest(
      store,
      APP,
      DRIVE,
      req('setMarkdown', { subject: 'did:ad:page', markdown: '# Hi' }),
    );

    expect(result).toEqual({ subject: 'did:ad:page' });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://node.test/app-write',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(sent).toEqual([
      {
        drive: DRIVE,
        app: APP,
        op: 'setMarkdown',
        subject: 'did:ad:page',
        markdown: '# Hi',
      },
    ]);
    expect(fetchResourceFromServer).toHaveBeenCalledWith('did:ad:page', {
      forceOverride: true,
    });
  });

  it('refuses a body outside the app, or one that is not text, before anything leaves', async () => {
    const store = fakeStore({ 'did:ad:theirs': DRIVE, 'did:ad:page': APP });

    await expect(
      handleRequest(
        store,
        APP,
        DRIVE,
        req('setMarkdown', { subject: 'did:ad:theirs', markdown: 'x' }),
      ),
    ).rejects.toThrow('only write its own data');
    await expect(
      handleRequest(
        store,
        APP,
        DRIVE,
        req('setMarkdown', { subject: 'did:ad:page', markdown: { a: 1 } }),
      ),
    ).rejects.toThrow('markdown is required');
    await expect(
      handleRequest(store, APP, DRIVE, req('setMarkdown', { markdown: 'x' })),
    ).rejects.toThrow('subject is required');
    expect(sent).toEqual([]);
  });

  it('reads the body from the node, signed by the person', async () => {
    vi.mocked(fetch).mockImplementation((async (
      url: string,
      init: RequestInit,
    ) => {
      sent.push({ url, ...JSON.parse(init.body as string) });

      return {
        ok: true,
        json: async () => ({ markdown: '# Hi\n\ntext' }),
        text: async () => '',
      } as unknown as Response;
    }) as never);

    expect(
      await handleRequest(
        fakeStore({ 'did:ad:page': APP }),
        APP,
        DRIVE,
        req('getMarkdown', { subject: 'did:ad:page' }),
      ),
    ).toBe('# Hi\n\ntext');
    expect(sent).toEqual([
      {
        url: 'https://node.test/app-document-markdown',
        subject: 'did:ad:page',
      },
    ]);
    expect(signRequest).toHaveBeenLastCalledWith(
      'https://node.test/app-document-markdown',
      expect.anything(),
      {},
      { method: 'POST', body: '{"subject":"did:ad:page"}' },
    );
  });

  it('reads a body with its version, and writes only over that version', async () => {
    const store = {
      ...fakeStore({ 'did:ad:page': APP }),
      fetchResourceFromServer: vi.fn(async () => undefined),
    } as unknown as Store;
    let status = 200;

    vi.mocked(fetch).mockImplementation((async (
      _url: string,
      init: RequestInit,
    ) => {
      sent.push(JSON.parse(init.body as string));

      return {
        ok: status === 200,
        status,
        json: async () => ({ markdown: 'text', version: 'v1' }),
        text: async () => 'edited since it was read',
      } as unknown as Response;
    }) as never);

    expect(
      await handleRequest(
        store,
        APP,
        DRIVE,
        req('readMarkdown', { subject: 'did:ad:page' }),
      ),
    ).toEqual({ markdown: 'text', version: 'v1' });

    const write = req('setMarkdown', {
      subject: 'did:ad:page',
      markdown: 'new',
      ifVersion: 'v1',
    });

    await handleRequest(store, APP, DRIVE, write);
    expect(sent.at(-1)).toMatchObject({ op: 'setMarkdown', ifVersion: 'v1' });

    // The node says the body moved on: the app gets a code it can act on.
    status = 409;
    await expect(handleRequest(store, APP, DRIVE, write)).rejects.toMatchObject(
      { code: 'conflict' },
    );
  });

  it('does not read the body of something this person cannot read', async () => {
    const store = {
      ...fakeStore(),
      getResource: async (subject: string) => ({
        subject,
        error: new Error('Unauthorized'),
      }),
    } as unknown as Store;

    await expect(
      handleRequest(store, APP, DRIVE, req('getMarkdown', { subject: 'x' })),
    ).rejects.toThrow('Unauthorized');
    expect(sent).toEqual([]);
  });

  it.each(['getMarkdown', 'setMarkdown'])(
    'says a drive without a node cannot do %s, rather than guessing',
    async op => {
      const store = {
        ...fakeStore({ 'did:ad:page': APP }),
        isUnhostedDrive: () => true,
      } as unknown as Store;

      await expect(
        handleRequest(
          store,
          APP,
          DRIVE,
          req(op, { subject: 'did:ad:page', markdown: 'x' }),
        ),
      ).rejects.toMatchObject({ code: 'unsupported' });
      expect(sent).toEqual([]);
    },
  );
});

describe('importing a file from a URL', () => {
  const importing = (
    store: Store,
    extra: Record<string, unknown>,
    consent = contacting(['https://files.example', 'https://e.example']),
  ) =>
    handleRequest(
      store,
      APP,
      DRIVE,
      req('importFile', extra),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      consent,
    );

  it('has the node download it into the app, and answers the new File', async () => {
    const fetchResourceFromServer = vi.fn(async () => undefined);
    const store = {
      ...fakeStore(),
      fetchResourceFromServer,
    } as unknown as Store;

    expect(
      await importing(store, {
        url: 'https://files.example/a%20b.png?sig=1',
        filename: 'a b.png',
        mimeType: 'image/png',
      }),
    ).toEqual({ subject: 'did:ad:written' });
    expect(sent).toEqual([
      {
        drive: DRIVE,
        app: APP,
        op: 'importFile',
        parent: APP,
        url: 'https://files.example/a%20b.png?sig=1',
        filename: 'a b.png',
        mimeType: 'image/png',
        importHosts: ['files.example', 'e.example'],
      },
    ]);
    // Only the node fetched; this page asked the node and nothing else.
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://node.test/app-write',
      expect.anything(),
    );
    expect(fetchResourceFromServer).toHaveBeenCalledWith('did:ad:written', {
      forceOverride: true,
    });
  });

  it('puts it under a parent the app may write, and nowhere else', async () => {
    const store = fakeStore({ 'did:ad:mine': APP, 'did:ad:theirs': DRIVE });

    await importing(store, {
      url: 'https://e.example/x',
      parent: 'did:ad:mine',
    });
    expect(sent[0]).toMatchObject({ op: 'importFile', parent: 'did:ad:mine' });

    await expect(
      importing(store, {
        url: 'https://e.example/x',
        parent: 'did:ad:theirs',
      }),
    ).rejects.toThrow('only write its own data');
    expect(sent).toHaveLength(1);
  });

  it('refuses anything but a plain https URL before asking the node', async () => {
    for (const url of [
      'http://e.example/x.png',
      'file:///etc/passwd',
      'https://user:pass@e.example/x.png',
      'javascript:alert(1)',
      'not a url',
      undefined,
      { href: 'https://e.example' },
    ]) {
      await expect(
        handleRequest(fakeStore(), APP, DRIVE, req('importFile', { url })),
      ).rejects.toThrow('Only a public https URL can be imported');
    }

    await expect(
      handleRequest(
        fakeStore(),
        APP,
        DRIVE,
        req('importFile', { url: 'https://e.example/x', filename: 7 }),
      ),
    ).rejects.toThrow('filename is a short text');
    expect(sent).toEqual([]);
  });

  it('says a drive without a node cannot import', async () => {
    const store = {
      ...fakeStore(),
      isUnhostedDrive: () => true,
    } as unknown as Store;

    await expect(
      importing(store, { url: 'https://e.example/x' }),
    ).rejects.toMatchObject({ code: 'unsupported' });
    expect(sent).toEqual([]);
  });

  it('asks about the host first, and sends nothing when refused', async () => {
    const ask = vi.fn(async (_: string) => false);

    await expect(
      importing(
        fakeStore(),
        { url: 'https://files.example/a.png' },
        contacting(['https://e.example'], ask),
      ),
    ).rejects.toMatchObject({
      code: 'forbidden',
      message: expect.stringContaining('files.example'),
    });
    expect(ask).toHaveBeenCalledExactlyOnceWith('https://files.example');
    expect(sent).toEqual([]);

    // The drive's own server is no other server.
    await importing(
      fakeStore(),
      { url: 'https://node.test/download/files/a.png' },
      contacting([], ask),
    );
    expect(ask).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(1);
  });
});

describe('isHostRequest', () => {
  it('ignores messages that are not ours', () => {
    expect(isHostRequest({ type: '__atomic_plugin_ready' })).toBe(false);
    expect(isHostRequest(null)).toBe(false);
    expect(isHostRequest({ __atomic: true })).toBe(false);
    expect(isHostRequest({ __atomic: true, id: 1 })).toBe(true);
  });
});

describe('integration-proxy capabilities', () => {
  const minted = {
    capability: 'payload.sig',
    connectionKey: 's1.grant',
    aud: 'https://proxy.example',
    exp: 1,
    connectionId: 'c1',
    platform: 'pets',
  };
  const proxy = {
    capability: vi.fn(async () => minted),
    connections: vi.fn(async () => [{ connectionId: 'c1', platform: 'pets' }]),
    origin: 'https://proxy.example',
  };

  it('mints a capability for the frame key, never touching the server', async () => {
    const result = await handleRequest(
      fakeStore(),
      APP,
      DRIVE,
      req('proxyCapability', {
        platform: 'pets',
        connectionId: 'c1',
        publicKey: 'frame-key',
      }),
      undefined,
      proxy,
    );
    expect(result).toEqual(minted);
    expect(proxy.capability).toHaveBeenCalledWith({
      platform: 'pets',
      connectionId: 'c1',
      publicKey: 'frame-key',
    });
    expect(sent).toEqual([]);
  });

  it('lists connection references, and none without a proxy', async () => {
    expect(
      await handleRequest(
        fakeStore(),
        APP,
        DRIVE,
        req('proxyConnections', { platform: 'pets' }),
        undefined,
        proxy,
      ),
    ).toEqual([{ connectionId: 'c1', platform: 'pets' }]);
    expect(
      await handleRequest(
        fakeStore(),
        APP,
        DRIVE,
        req('proxyConnections', { platform: 'pets' }),
      ),
    ).toEqual([]);
  });

  it('refuses without a proxy, a connection or a frame key', async () => {
    await expect(
      handleRequest(
        fakeStore(),
        APP,
        DRIVE,
        req('proxyCapability', {
          platform: 'pets',
          connectionId: 'c1',
          publicKey: 'k',
        }),
      ),
    ).rejects.toThrow('cannot reach the integration proxy');
    await expect(
      handleRequest(
        fakeStore(),
        APP,
        DRIVE,
        req('proxyCapability', { platform: 'pets', publicKey: 'k' }),
        undefined,
        proxy,
      ),
    ).rejects.toThrow('connectionId is required');
    await expect(
      handleRequest(
        fakeStore(),
        APP,
        DRIVE,
        req('proxyCapability', { platform: 'pets', connectionId: 'c1' }),
        undefined,
        proxy,
      ),
    ).rejects.toThrow('publicKey is required');
  });

  it('no longer relays proxy calls through the page', async () => {
    await expect(
      handleRequest(
        fakeStore(),
        APP,
        DRIVE,
        req('proxy', { platform: 'pets', connectionId: 'c1', path: '/pets' }),
        undefined,
        proxy,
      ),
    ).rejects.toThrow();
  });
});

describe('proxyFetch', () => {
  const proxy = {
    // Stands in for the page's check that the connection is the user's and
    // delegated to this app; it only knows `c1`.
    capability: vi.fn(async ({ connectionId }: { connectionId: string }) => {
      if (connectionId !== 'c1') throw new Error('Not delegated to this app');

      return {
        capability: 'cap-c1',
        connectionKey: 's1.grant-c1',
        aud: 'https://proxy.example',
        exp: Date.now() / 1000 + 600,
        connectionId,
        platform: 'pets',
      };
    }),
    connections: vi.fn(),
    origin: 'https://proxy.example',
  };
  const mint = (connectionId: string, app = APP, store = fakeStore()) =>
    handleRequest(
      store,
      app,
      DRIVE,
      req('proxyCapability', {
        platform: 'pets',
        connectionId,
        publicKey: 'frame-key',
      }),
      undefined,
      proxy,
    );
  const call = (
    extra: Record<string, unknown>,
    app = APP,
    store = fakeStore(),
  ) =>
    handleRequest(
      store,
      app,
      DRIVE,
      req('proxyFetch', {
        url: 'https://proxy.example/proxy/c1/pets/pets',
        method: 'GET',
        headers: {
          Authorization: 'Capability cap-c1',
          'x-atomic-agent': 'a',
          'x-connection-key': 's1.grant-c1',
        },
        ...extra,
      }),
      undefined,
      proxy,
    );

  beforeEach(() => mint('c1'));
  afterEach(() => vi.unstubAllGlobals());

  it('sends only for a connection this page minted this app a capability for', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    const refused = 'no access to that connection';

    // A connection nobody minted for, whatever the frame puts in the header.
    await expect(
      call({ url: 'https://proxy.example/proxy/c2/pets/pets' }),
    ).rejects.toThrow(refused);
    await expect(mint('c2')).rejects.toThrow('Not delegated');
    await expect(
      call({ url: 'https://proxy.example/proxy/c2/pets/pets' }),
    ).rejects.toThrow(refused);
    // Not the proxy's connection routes at all.
    await expect(call({ url: 'https://proxy.example/proxy/' })).rejects.toThrow(
      refused,
    );
    await expect(
      call({ url: 'https://proxy.example/proxy/x/../c1/../c2/pets/pets' }),
    ).rejects.toThrow(refused);
    // The right connection, with a capability the page did not mint, or none.
    await expect(
      call({ headers: { Authorization: 'Capability other' } }),
    ).rejects.toThrow(refused);
    await expect(call({ headers: {} })).rejects.toThrow(refused);
    // Another platform than the capability names.
    await expect(
      call({ url: 'https://proxy.example/proxy/c1/other/pets' }),
    ).rejects.toThrow(refused);
    // Another app, or another signed-in user, has its own capabilities.
    await expect(call({}, 'did:ad:other-app')).rejects.toThrow(refused);
    await expect(
      call({}, APP, {
        ...fakeStore(),
        getAgent: () => ({ subject: 'did:ad:agent:someone-else' }),
      } as never),
    ).rejects.toThrow(refused);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the credentials the page minted, not the ones the frame built', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);

    await call({
      headers: {
        authorization: 'Capability cap-c1',
        'x-connection-key': 's1.something-else',
        'x-atomic-signature': 'sig',
      },
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    const headers = new Headers(init.headers);
    expect(url).toBe('https://proxy.example/proxy/c1/pets/pets');
    expect(headers.get('authorization')).toBe('Capability cap-c1');
    expect(headers.get('x-connection-key')).toBe('s1.grant-c1');
    expect(headers.get('x-atomic-signature')).toBe('sig');
  });

  it('sends to the proxy origin and returns only allowlisted headers', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: { etag: '"1"', 'set-cookie': 'x=y', 'x-secret': 's' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await call({});

    expect(result).toEqual({
      status: 200,
      headers: { etag: '"1"', 'content-type': 'text/plain;charset=UTF-8' },
      text: '{"ok":true}',
    });
    const init = (
      fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    )[1];
    expect(init.credentials).toBe('omit');
    expect(init.redirect).toBe('error');
    // The key grant reaches the proxy; it is the only way to open the
    // connection's credential.
    expect(new Headers(init.headers).get('x-connection-key')).toBe(
      's1.grant-c1',
    );
  });

  it('refuses another origin, a non-proxy path and bad methods', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      call({ url: 'https://evil.example/proxy/c1/pets/pets' }),
    ).rejects.toThrow('only call the integration proxy');
    await expect(call({ url: 'https://proxy.example/other' })).rejects.toThrow(
      'only call the integration proxy',
    );
    await expect(call({ method: 'TRACE' })).rejects.toThrow(
      'Invalid proxy method',
    );
    await expect(call({ headers: { Cookie: 'a=b' } })).rejects.toThrow(
      'not allowed',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a response over the size limit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x'.repeat(10 * 1024 * 1024 + 1))),
    );

    await expect(call({})).rejects.toThrow('exceeds 10 MB');
  });
});

describe('proxyDocument', () => {
  const proxy = {
    capability: vi.fn(),
    connections: vi.fn(),
    origin: 'https://proxy.example',
  };
  const call = (platform: unknown, withProxy = true) =>
    handleRequest(
      fakeStore(),
      APP,
      DRIVE,
      req('proxyDocument', { platform }),
      undefined,
      withProxy ? proxy : undefined,
    );

  afterEach(() => vi.unstubAllGlobals());

  it('reads the API document and its selection from the catalog', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.credentials).toBe('omit');
      expect(init.redirect).toBe('error');

      return url.endsWith('.yaml')
        ? new Response('openapi: 3.1.0')
        : new Response('{"paths":[]}');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(call('pets')).resolves.toEqual({
      text: 'openapi: 3.1.0',
      selection: '{"paths":[]}',
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://proxy.example/catalog/pets.yaml',
      'https://proxy.example/catalog/pets.selection.json',
    ]);
  });

  it('leaves the selection out when the catalog has none', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('.yaml')
          ? new Response('openapi: 3.1.0')
          : new Response('', { status: 404 }),
      ),
    );

    await expect(call('pets')).resolves.toEqual({ text: 'openapi: 3.1.0' });
  });

  it('refuses a platform that is not a catalog id, before fetching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    for (const platform of ['../secrets', 'Pets', 'a/b', '', 'x'.repeat(81)])
      await expect(call(platform)).rejects.toThrow();

    await expect(call('pets', false)).rejects.toThrow(
      'cannot reach the integration proxy',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a missing platform and a failing catalog', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 404 })),
    );
    await expect(call('pets')).rejects.toThrow('has no platform pets');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 502 })),
    );
    await expect(call('pets')).rejects.toThrow('HTTP 502');
  });
});

describe('proxyPlatforms', () => {
  const proxy = {
    capability: vi.fn(),
    connections: vi.fn(),
    origin: 'https://proxy.example',
  };
  const call = () =>
    handleRequest(
      fakeStore(),
      APP,
      DRIVE,
      req('proxyPlatforms'),
      undefined,
      proxy,
    );

  afterEach(() => vi.unstubAllGlobals());

  it('lists the services from the app index, skipping invalid entries', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        version: 1,
        platforms: [
          { id: 'github', name: 'GitHub', description: ' Issues and PRs ' },
          { id: 'pets', name: '' },
          { id: '../x', name: 'Bad' },
          { id: 'github', name: 'Duplicate' },
          null,
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(call()).resolves.toEqual({
      origin: 'https://proxy.example',
      platforms: [
        { id: 'github', name: 'GitHub', description: 'Issues and PRs' },
        { id: 'pets', name: 'pets' },
      ],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://proxy.example/catalog/apps',
      expect.objectContaining({ credentials: 'omit', redirect: 'error' }),
    );
  });

  it('keeps an icon only when it is an image to show in an <img>', async () => {
    const svg = 'data:image/svg+xml,%3Csvg%3E';
    const icons: Record<string, [unknown, boolean]> = {
      svg: [svg, true],
      'svg-base64': ['data:image/svg+xml;base64,PHN2Zz4=', true],
      png: ['data:image/png;base64,iVBORw0KGgo=', true],
      https: ['https://proxy.example/logo.svg', true],
      http: ['http://proxy.example/logo.svg', false],
      html: ['data:text/html,<b>x</b>', false],
      script: ['javascript:alert(1)', false],
      markup: ['<svg onload="alert(1)">', false],
      relative: ['/logo.svg', false],
      long: [svg + 'x'.repeat(20_000), false],
      object: [{ url: svg }, false],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          platforms: Object.entries(icons).map(([id, [icon]]) => ({
            id,
            icon,
          })),
        }),
      ),
    );

    const { platforms } = (await call()) as {
      platforms: { id: string; icon?: string }[];
    };
    expect(platforms).toHaveLength(Object.keys(icons).length);

    for (const { id, icon } of platforms)
      expect(icon, id).toBe(icons[id][1] ? icons[id][0] : undefined);
  });

  it('reports a proxy without an app index', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 404 })),
    );
    await expect(call()).rejects.toThrow('HTTP 404');
  });

  it('reports a failing catalog', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 500 })),
    );
    await expect(call()).rejects.toThrow('HTTP 500');
  });
});

describe('getMany', () => {
  /** A store holding `rows` in memory; anything else cannot be read. */
  function rowStore(
    rows: Record<string, Record<string, unknown>>,
    creators: Record<string, string> = {},
  ) {
    const getResource = vi.fn(async (subject: string) => ({
      subject,
      title: String(rows[subject]?.name ?? subject),
      error: rows[subject] ? undefined : new Error(`Unauthorized: ${subject}`),
      get: (property: string) =>
        property === core.properties.parent ? APP : undefined,
      getPropVals: () => ({ ...rows[subject] }),
      getCreatedBy: () => creators[subject],
    }));

    const store = {
      getResource,
      isUnhostedDrive: () => false,
    } as unknown as Store;

    return { store, getResource, rows };
  }

  it('reads each subject as get does, in order, in one answer', async () => {
    const { store, rows } = rowStore({
      'did:ad:a': { name: 'A' },
      'did:ad:b': { name: 'B' },
    });

    const many = (await handleRequest(
      store,
      APP,
      DRIVE,
      req('getMany', { subjects: ['did:ad:b', 'did:ad:a'] }),
    )) as unknown[];
    expect(many).toEqual([
      { subject: 'did:ad:b', title: 'B', props: { name: 'B' }, loading: false },
      { subject: 'did:ad:a', title: 'A', props: { name: 'A' }, loading: false },
    ]);

    // Same store, same state as `get`: a write this page already applied is
    // what both see.
    rows['did:ad:a'] = { name: 'A, edited' };
    const [one] = (await handleRequest(
      store,
      APP,
      DRIVE,
      req('getMany', { subjects: ['did:ad:a'] }),
    )) as Array<{ props: unknown }>;
    const single = (await handleRequest(
      store,
      APP,
      DRIVE,
      req('get', { subject: 'did:ad:a' }),
    )) as { propVals: unknown };
    expect(one.props).toEqual(single.propVals);
    expect(one.props).toEqual({ name: 'A, edited' });
    expect(sent).toEqual([]);
  });

  // A resource in the browser has its creator in its genesis certificate, not
  // as a property, so a view could not tell who made what it lists (#3273).
  it('tells who created each resource, as get does', async () => {
    const { store } = rowStore(
      { 'did:ad:a': { name: 'A' }, 'did:ad:b': { name: 'B' } },
      { 'did:ad:a': 'atomic:agent:polle' },
    );

    const [a, b] = (await handleRequest(
      store,
      APP,
      DRIVE,
      req('getMany', { subjects: ['did:ad:a', 'did:ad:b'] }),
    )) as Array<{ props: Record<string, unknown> }>;
    const single = (await handleRequest(
      store,
      APP,
      DRIVE,
      req('get', { subject: 'did:ad:a' }),
    )) as { propVals: Record<string, unknown> };

    expect(a.props).toEqual({
      name: 'A',
      [server.properties.createdBy]: 'atomic:agent:polle',
    });
    expect(single.propVals).toEqual(a.props);
    // Unknown creator: nothing is made up.
    expect(b.props).toEqual({ name: 'B' });
  });

  it('reports one it cannot read in its place, without failing the rest', async () => {
    const { store } = rowStore({ 'did:ad:a': { name: 'A' } });

    expect(
      await handleRequest(
        store,
        APP,
        DRIVE,
        req('getMany', { subjects: ['did:ad:secret', 'did:ad:a'] }),
      ),
    ).toEqual([
      { subject: 'did:ad:secret', error: 'Unauthorized: did:ad:secret' },
      expect.objectContaining({ subject: 'did:ad:a' }),
    ]);
  });

  it(`refuses more than ${MAX_GET_MANY} before reading any`, async () => {
    const { store, getResource } = rowStore({});
    const subjects = Array.from(
      { length: MAX_GET_MANY + 1 },
      (_, i) => `did:ad:${i}`,
    );

    await expect(
      handleRequest(store, APP, DRIVE, req('getMany', { subjects })),
    ).rejects.toThrow(`at most ${MAX_GET_MANY}`);
    expect(getResource).not.toHaveBeenCalled();
  });

  it.each([undefined, 'did:ad:a', [42], [''], [{ subject: 'did:ad:a' }]])(
    'refuses %j as subjects',
    async subjects => {
      const { store, getResource } = rowStore({});
      await expect(
        handleRequest(store, APP, DRIVE, req('getMany', { subjects })),
      ).rejects.toThrow('array of subjects');
      expect(getResource).not.toHaveBeenCalled();
    },
  );
});

describe('call', () => {
  /** A person who lets the app read the whole drive, or `granted`. */
  const allows = (granted = [DRIVE], ask = async () => false) => ({
    ...contacting([]),
    granted: () => granted,
    ask,
  });
  const call = (extra: Record<string, unknown> = {}, consent = allows()) =>
    handleRequest(
      fakeStore(),
      APP,
      DRIVE,
      req('call', {
        interface: 'atomic:example/counter@1',
        function: 'increment',
        args: { n: 1 },
        ...extra,
      }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      consent,
    );
  const answer = (status: number, body: unknown) =>
    vi.mocked(fetch).mockImplementationOnce((async () => ({
      ok: status < 400,
      status,
      text: async () =>
        typeof body === 'string' ? body : JSON.stringify(body),
    })) as unknown as typeof fetch);

  it('asks for the whole drive first, as an export can answer with any of it', async () => {
    const ask = vi.fn(async () => false);
    await expect(call({}, allows([], ask))).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(ask).toHaveBeenCalledExactlyOnceWith(DRIVE);
    expect(fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/host/call'),
      expect.anything(),
    );
  });

  it('posts a signed call to the drive server and returns the result', async () => {
    answer(200, { result: { value: 2 } });

    expect(await call()).toEqual({ value: 2 });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://node.test/host/call');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      drive: DRIVE,
      interface: 'atomic:example/counter@1',
      function: 'increment',
      args: { n: 1 },
      allowEffects: ['read'],
    });
  });

  it('signs the method and the exact body (version 2), and only allows read exports', async () => {
    answer(200, { result: {} });
    await call();
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];

    expect(signRequest).toHaveBeenCalledWith(
      'https://node.test/host/call',
      expect.anything(),
      {},
      { method: 'POST', body: init.body },
    );
    // The frame cannot widen it: its own `allowEffects` is never read.
    answer(200, { result: {} });
    await call({ allowEffects: ['write'] });
    const [, second] = vi.mocked(fetch).mock.calls[1] as [string, RequestInit];

    expect(JSON.parse(second.body as string).allowEffects).toEqual(['read']);
  });

  it('turns an error body into a HostError with its code', async () => {
    answer(403, { error: { code: 'forbidden', message: 'no right' } });

    await expect(call()).rejects.toMatchObject({
      name: 'HostError',
      code: 'forbidden',
      message: 'no right',
    });
  });

  it('reports a non-JSON failure as internal, and checks its input', async () => {
    answer(502, 'Bad gateway');

    await expect(call()).rejects.toMatchObject({ code: 'internal' });
    await expect(call({ interface: '' })).rejects.toThrow('interface');
    await expect(call({ args: 'x' })).rejects.toThrow('object');
  });
});
