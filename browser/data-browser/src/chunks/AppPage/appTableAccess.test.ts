import { beforeEach, describe, expect, it, vi } from 'vitest';
import { core, type Store } from '@tomic/react';
import { grantAppTable, revokeAppTable } from './appTableAccess';
import { isWithinApp } from './hostStore';

const appAgentOf = vi.hoisted(() => vi.fn());
vi.mock('./appAgent', () => ({ appAgentOf }));

const APP = 'did:ad:app';
const DRIVE = 'did:ad:drive';
const AGENT = 'did:ad:agent:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ME = 'did:ad:agent:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

type Records = Record<string, Record<string, unknown>>;

/** A store over plain records: `push`, `set` and `save` edit them in place. */
function fakeStore(records: Records) {
  const saved: string[] = [];
  const store = {
    noServer: false,
    getServerUrl: () => 'https://node.test',
    isUnhostedDrive: () => false,
    getResource: async (subject: string) => {
      const props = (records[subject] ??= {});

      return {
        subject,
        error: undefined,
        get: (property: string) => props[property],
        push: (property: string, values: unknown[]) => {
          props[property] = [
            ...((props[property] as unknown[] | undefined) ?? []),
            ...values,
          ];
        },
        set: async (property: string, value: unknown) => {
          props[property] = value;
        },
        save: async () => {
          saved.push(subject);
        },
      };
    },
  } as unknown as Store;

  return { store, saved };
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

describe('isWithinApp', () => {
  const records = (): Records => ({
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

  it('keeps an app without a known agent in its own subtree', async () => {
    appAgentOf.mockRejectedValue(new Error('no identity'));
    const { store } = fakeStore(records());

    expect(await isWithinApp(store, 'did:ad:row', 'did:ad:app-2', DRIVE)).toBe(
      false,
    );
    expect(await isWithinApp(store, 'did:ad:row', APP)).toBe(false);
  });
});
