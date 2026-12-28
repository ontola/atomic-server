import { beforeEach, describe, expect, it, vi } from 'vitest';
import { core, SaveQueuedError, server, type Store } from '@tomic/react';
import { NoAppAgentError } from './appAgent';
import { grantAppTable, revokeAppTable, tablesOfApp } from './appTableAccess';
import { isWithinApp } from './hostStore';

const appAgentOf = vi.hoisted(() => vi.fn());
vi.mock('./appAgent', async importOriginal => ({
  ...(await importOriginal<typeof import('./appAgent')>()),
  appAgentOf,
}));

const APP = 'did:ad:app';
const DRIVE = 'did:ad:drive';
const AGENT = 'did:ad:agent:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ME = 'did:ad:agent:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

type Records = Record<string, Record<string, unknown>>;

/** A store over plain records: `set` and `save` edit them in place. */
function fakeStore(records: Records, person: string | undefined = ME) {
  const saved: string[] = [];
  /** What the next saves fail with. */
  const refusals: Error[] = [];

  // Write rights by the parent walk, as `Resource.canWrite` does.
  const canWrite = (subject: string, agent: string): boolean => {
    for (let at: string | undefined = subject; at; ) {
      const props: Record<string, unknown> = records[at] ?? {};
      const writers = props[core.properties.write];
      if (Array.isArray(writers) && writers.includes(agent)) return true;
      at = props[core.properties.parent] as string | undefined;
    }

    return false;
  };

  const store = {
    noServer: false,
    getAgent: () => (person ? { subject: person } : undefined),
    getServerUrl: () => 'https://node.test',
    isUnhostedDrive: () => false,
    wasReadFromServer: () => true,
    getResource: async (subject: string) => {
      const props = (records[subject] ??= {});

      return {
        subject,
        error: undefined,
        get: (property: string) => props[property],
        getSubjects: (property: string) => props[property] ?? [],
        remove: (property: string) => delete props[property],
        hasClasses: (...classes: string[]) =>
          classes.every(c =>
            (props[core.properties.isA] as string[] | undefined)?.includes(c),
          ),
        canWrite: async (agent: string) => [
          canWrite(subject, agent),
          undefined,
        ],
        set: async (property: string, value: unknown) => {
          props[property] = value;
        },
        save: async () => {
          if (refusals.length > 0) throw refusals.pop();
          saved.push(subject);
        },
      };
    },
  } as unknown as Store;

  return { store, saved, refusals };
}

beforeEach(() => {
  appAgentOf.mockReset();
  appAgentOf.mockResolvedValue(AGENT);
});

describe('grantAppTable', () => {
  it("names the app's agent in a table's write rights", async () => {
    const records: Records = {
      'did:ad:table': {
        [core.properties.parent]: DRIVE,
        [core.properties.write]: [ME],
      },
    };
    const { store, saved } = fakeStore(records);
    await grantAppTable(store, {
      drive: DRIVE,
      app: APP,
      table: 'did:ad:table',
    });

    expect(records['did:ad:table'][core.properties.write]).toEqual([ME, AGENT]);
    expect(saved).toEqual(['did:ad:table']);

    // Twice is once: the agent is already named.
    await grantAppTable(store, {
      drive: DRIVE,
      app: APP,
      table: 'did:ad:table',
    });
    expect(saved).toEqual(['did:ad:table']);
  });

  it('adds to the rights the server has, not to an older copy of them', async () => {
    const records: Records = {
      [DRIVE]: { [core.properties.write]: [ME] },
      'did:ad:table': { [core.properties.parent]: DRIVE },
    };
    const { store } = fakeStore(records);
    store.wasReadFromServer = () => false;
    store.fetchResourceFromServer = (async (subject: string) => {
      records[subject][core.properties.write] = [ME];

      return store.getResource(subject);
    }) as Store['fetchResourceFromServer'];
    await grantAppTable(store, {
      drive: DRIVE,
      app: APP,
      table: 'did:ad:table',
    });

    expect(records['did:ad:table'][core.properties.write]).toEqual([ME, AGENT]);
  });

  it('grants nothing on a table the app already holds', async () => {
    const { store, saved } = fakeStore({
      'did:ad:own': { [core.properties.parent]: APP },
    });
    await grantAppTable(store, { drive: DRIVE, app: APP, table: 'did:ad:own' });

    expect(saved).toEqual([]);
    expect(appAgentOf).not.toHaveBeenCalled();
  });
});

describe('revokeAppTable', () => {
  it("takes the app's agent off the table, and only it", async () => {
    const records: Records = {
      'did:ad:table': { [core.properties.write]: [ME, AGENT] },
    };
    const { store, saved } = fakeStore(records);
    await revokeAppTable(store, {
      drive: DRIVE,
      app: APP,
      table: 'did:ad:table',
    });

    expect(records['did:ad:table'][core.properties.write]).toEqual([ME]);
    expect(saved).toEqual(['did:ad:table']);
  });
});

describe('a save that is refused', () => {
  const ref = { drive: DRIVE, app: APP, table: 'did:ad:table' };

  it.each([
    ['grant', grantAppTable, [ME], [ME, AGENT]],
    ['revoke', revokeAppTable, [ME, AGENT], [ME]],
  ] as const)(
    'leaves the rights as they were, so that a second %s does it',
    async (_name, change, before, after) => {
      const records: Records = {
        'did:ad:table': { [core.properties.write]: [...before] },
      };
      const { store, saved, refusals } = fakeStore(records);
      refusals.push(new Error('refused'));

      await expect(change(store, ref)).rejects.toThrow('refused');
      expect(records['did:ad:table'][core.properties.write]).toEqual(before);

      await change(store, ref);
      expect(records['did:ad:table'][core.properties.write]).toEqual(after);
      expect(saved).toEqual(['did:ad:table']);
    },
  );

  it('keeps what waits to be sent', async () => {
    const records: Records = {
      'did:ad:table': { [core.properties.write]: [ME] },
    };
    const { store, refusals } = fakeStore(records);
    refusals.push(new SaveQueuedError('did:ad:table'));

    await expect(grantAppTable(store, ref)).rejects.toThrow();
    expect(records['did:ad:table'][core.properties.write]).toEqual([ME, AGENT]);
  });

  it('is told of when the agent of the app is not known', async () => {
    appAgentOf.mockResolvedValue(undefined);
    const records: Records = {
      'did:ad:table': { [core.properties.write]: [ME, AGENT] },
    };
    const { store } = fakeStore(records);

    await expect(revokeAppTable(store, ref)).rejects.toThrow('not taken back');
    expect(records['did:ad:table'][core.properties.write]).toEqual([ME, AGENT]);
  });
});

describe('the tables an app changes', () => {
  const ref = { drive: DRIVE, app: APP };

  it('are none for an app that never got an agent', async () => {
    appAgentOf.mockRejectedValue(new NoAppAgentError('none'));

    expect(await tablesOfApp(fakeStore({}).store, ref)).toEqual([]);
  });

  it('are unknown when the server does not answer', async () => {
    appAgentOf.mockRejectedValue(new Error('No connection'));

    await expect(tablesOfApp(fakeStore({}).store, ref)).rejects.toThrow(
      'No connection',
    );
  });
});

describe('isWithinApp', () => {
  const records = (): Records => ({
    [DRIVE]: { [core.properties.write]: [ME] },
    'did:ad:table': {
      [core.properties.parent]: DRIVE,
      [core.properties.write]: [AGENT],
    },
    'did:ad:row': { [core.properties.parent]: 'did:ad:table' },
    'did:ad:other': { [core.properties.parent]: DRIVE },
  });

  it('lets the app write a granted table and its rows', async () => {
    const { store } = fakeStore(records());

    expect(await isWithinApp(store, 'did:ad:row', APP, DRIVE)).toBe(true);
    expect(await isWithinApp(store, 'did:ad:other', APP, DRIVE)).toBe(false);
  });

  it('needs the person to be allowed to write the granted table too', async () => {
    const readOnly = 'did:ad:agent:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    const { store } = fakeStore(records(), readOnly);

    expect(await isWithinApp(store, 'did:ad:row', APP, DRIVE)).toBe(false);
  });

  it('keeps an app without a known agent in its own subtree', async () => {
    appAgentOf.mockRejectedValue(new Error('no identity'));
    const { store } = fakeStore(records());

    expect(await isWithinApp(store, 'did:ad:row', 'did:ad:app-2', DRIVE)).toBe(
      false,
    );
    expect(await isWithinApp(store, 'did:ad:row', APP)).toBe(false);
  });

  it('lets a packaged Installation write under a resource granted to its pluginAgent', async () => {
    // A Platform in the drive root that core's Connect granted the
    // Installation's agent, with a Principal and a Collection under it.
    const INSTALLATION = 'did:ad:installation';
    const PLUGIN_AGENT =
      'did:ad:agent:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
    appAgentOf.mockRejectedValue(new Error('not asked for an Installation'));
    const { store } = fakeStore({
      [DRIVE]: { [core.properties.write]: [ME] },
      [INSTALLATION]: {
        [core.properties.isA]: [server.classes.installation],
        [core.properties.parent]: DRIVE,
        [server.properties.pluginAgent]: PLUGIN_AGENT,
      },
      'did:ad:platform': {
        [core.properties.parent]: DRIVE,
        [core.properties.write]: [PLUGIN_AGENT],
      },
      'did:ad:principal': { [core.properties.parent]: 'did:ad:platform' },
      'did:ad:collection': { [core.properties.parent]: 'did:ad:principal' },
      'did:ad:other': { [core.properties.parent]: DRIVE },
    });

    for (const subject of [
      'did:ad:platform',
      'did:ad:principal',
      'did:ad:collection',
    ])
      expect(await isWithinApp(store, subject, INSTALLATION, DRIVE)).toBe(true);
    expect(await isWithinApp(store, 'did:ad:other', INSTALLATION, DRIVE)).toBe(
      false,
    );
    expect(appAgentOf).not.toHaveBeenCalled();
  });

  describe('for an Installation whose copy here has no pluginAgent', () => {
    // The server adds it when it serves the Installation; a copy from this
    // device's own database lacks it, such as after Connect's round trip.
    const setup = (installation: string) =>
      fakeStore({
        [DRIVE]: { [core.properties.write]: [ME] },
        [installation]: {
          [core.properties.isA]: [server.classes.installation],
          [core.properties.parent]: DRIVE,
        },
        'did:ad:platform': {
          [core.properties.parent]: DRIVE,
          [core.properties.write]: [AGENT, ME],
        },
      }).store;

    it('asks the server for its agent', async () => {
      appAgentOf.mockResolvedValue(AGENT);
      const app = 'did:ad:copy-1';

      expect(await isWithinApp(setup(app), 'did:ad:platform', app, DRIVE)).toBe(
        true,
      );
    });

    it('refuses when the server names nobody, or the person', async () => {
      appAgentOf.mockRejectedValueOnce(new NoAppAgentError('none'));
      expect(
        await isWithinApp(
          setup('did:ad:copy-2'),
          'did:ad:platform',
          'did:ad:copy-2',
          DRIVE,
        ),
      ).toBe(false);

      appAgentOf.mockResolvedValue(ME);
      expect(
        await isWithinApp(
          setup('did:ad:copy-3'),
          'did:ad:platform',
          'did:ad:copy-3',
          DRIVE,
        ),
      ).toBe(false);
    });

    it('does not ask for a drive that no server hosts', async () => {
      appAgentOf.mockClear();
      const store = setup('did:ad:copy-4');
      store.isUnhostedDrive = () => true;

      expect(
        await isWithinApp(store, 'did:ad:platform', 'did:ad:copy-4', DRIVE),
      ).toBe(false);
      expect(appAgentOf).not.toHaveBeenCalled();
    });
  });
});
