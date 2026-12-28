// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { core, dataBrowser, Datatype, server, Store } from '@tomic/react';
import {
  appChanges,
  appReads,
  handleRequest,
  type HostRequest,
} from './hostStore';
import { revokeAppTable, tableAgentOf } from './appTableAccess';
import { TableQuestions, type TableQuestion } from './tableQuestions';
import { saveChangesSeen } from './changesSeen';
import { readConsent } from './appReads';
import { readCheckedApp } from './readCheckedApp';

const maker = vi.hoisted(() => ({ current: '' }));
vi.mock('./ownApp', async importOriginal => {
  const actual = await importOriginal<typeof import('./ownApp')>();

  // Certificates have tests of their own (`ownApp.ts`).
  return {
    ...actual,
    birthCertificate: async () => ({}),
    isBy: (_cert: unknown, agent: string) => agent === maker.current,
  };
});
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  signRequest: async () => ({}),
}));

// Making one tells which terms this build ships with.
new Store();

const key = (letter: string) => `did:ad:agent:${letter.repeat(43)}`;
const ME = key('B');
const AGENT = key('A');
const APP = 'did:ad:app';
const DRIVE = 'did:ad:drive';
const TABLE = 'did:ad:plants';
const ROW = 'did:ad:monstera';
const PLANT = 'did:ad:plant';
const DAYS = 'did:ad:days';
const p = core.properties;

const drive = (): Record<string, Record<string, unknown>> => ({
  [DRIVE]: {
    [p.isA]: [server.classes.drive],
    [p.name]: 'Thuis',
    [p.write]: [ME],
    [server.properties.defaultOntology]: 'did:ad:ontology',
    'did:ad:p-identities': 'did:ad:identities',
  },
  'did:ad:ontology': {
    [p.properties]: ['did:ad:p-identities', 'did:ad:p-catalog'],
    [p.classes]: ['did:ad:c-app'],
  },
  'did:ad:p-identities': { [p.shortname]: 'app-identities' },
  'did:ad:p-catalog': { [p.shortname]: 'app-catalog-id' },
  'did:ad:c-app': { [p.shortname]: 'app' },
  'did:ad:identities': { [p.parent]: DRIVE },
  [AGENT]: {
    [p.parent]: 'did:ad:identities',
    [dataBrowser.properties.resources]: [APP],
  },
  [APP]: {
    [p.name]: 'Water geven',
    [p.parent]: DRIVE,
    [p.isA]: ['did:ad:c-app'],
    [p.read]: [AGENT],
    [p.write]: [AGENT],
  },
  'did:ad:garden': { [p.name]: 'Tuin', [p.parent]: DRIVE },
  [TABLE]: {
    [p.name]: 'Mijn planten',
    [p.parent]: 'did:ad:garden',
    [p.isA]: [dataBrowser.classes.table],
    [p.classtype]: PLANT,
  },
  [PLANT]: { [p.isA]: [core.classes.class], [p.parent]: DRIVE },
  [ROW]: { [p.name]: 'Monstera', [p.parent]: TABLE, [p.isA]: [PLANT] },
  'did:ad:board': {
    [p.parent]: TABLE,
    [p.isA]: [dataBrowser.classes.view],
  },
  'did:ad:document': { [p.parent]: DRIVE, [p.isA]: ['did:ad:doc'] },
});

let records: ReturnType<typeof drive>;
/** What the server was asked to write, on a hosted drive. */
let sent: Record<string, unknown>[];

function storeOf(unhosted: boolean, person = ME) {
  const wrap = (subject: string) => {
    const own = () => (records[subject] ??= {});

    return {
      subject,
      get title() {
        return String(own()[p.name] ?? subject);
      },
      get: (property: string) => own()[property],
      getSubjects: (property: string) => own()[property] ?? [],
      getCreatedBy: () => undefined,
      getClasses: () => own()[p.isA] ?? [],
      getPropVals: () => ({ ...own() }),
      getEntries: () => Object.entries(own()),
      hasClasses: (...wanted: string[]) =>
        wanted.every(each =>
          ((own()[p.isA] as string[] | undefined) ?? []).includes(each),
        ),
      loadRights: async () => undefined,
      canWrite: async (agent: string) => {
        for (let at: unknown = subject; typeof at === 'string'; ) {
          const props: Record<string, unknown> = records[at] ?? {};
          if ((props[p.write] as string[] | undefined)?.includes(agent))
            return [true];
          at = props[p.parent];
        }

        return [false];
      },
      set: async (property: string, value: unknown) => {
        own()[property] = value;
      },
      push: (property: string, values: unknown[]) => {
        own()[property] = [
          ...((own()[property] as unknown[] | undefined) ?? []),
          ...values,
        ];
      },
      remove: (property: string) => delete own()[property],
      save: async () => undefined,
      destroy: async () => delete records[subject],
    };
  };

  return {
    noServer: false,
    resources: {
      get: (subject: string) => (records[subject] ? wrap(subject) : undefined),
    },
    normalizeSubject: (subject: string) => subject,
    getDrive: () => DRIVE,
    getAgent: () => ({ subject: person }),
    getServerUrl: () => 'https://node.test',
    isUnhostedDrive: () => unhosted,
    isUnhostedSubject: () => unhosted,
    getResource: async (subject: string) => wrap(subject),
    getResourceLoading: wrap,
    getProperty: async (subject: string) => ({
      shortname: subject,
      datatype:
        {
          [DAYS]: Datatype.INTEGER,
          [p.write]: Datatype.RESOURCEARRAY,
          [p.read]: Datatype.RESOURCEARRAY,
          'https://atomicdata.dev/properties/append': Datatype.RESOURCEARRAY,
        }[subject] ?? Datatype.STRING,
    }),
    newResource: async ({ parent, isA }: { parent: string; isA: string[] }) => {
      const subject = `did:ad:new-${Object.keys(records).length}`;
      records[subject] = { [p.parent]: parent, [p.isA]: isA };

      return wrap(subject);
    },
    removeResource: () => undefined,
    outbox: { whenHydrated: async () => undefined, getEntry: () => undefined },
    getSyncStatus: () => ({ serverConnected: false }),
    fetchResourceFromServer: async () => undefined,
    localDriveSubjects: async () => [],
  } as unknown as Store;
}

/** One opening of the app, by somebody who gives these answers. */
function opened(store: Store, reply: 'yes' | 'no' = 'yes') {
  const asked: TableQuestion[] = [];
  /** What they were asked to let the app read, and nothing more. */
  const askedToRead: string[] = [];
  const granted: string[] = [];
  const place = { drive: DRIVE, app: APP };
  const consent = readConsent(
    () => granted,
    root =>
      questions.read(root, async () => {
        askedToRead.push(root);
        if (reply === 'yes') granted.push(root);

        return reply === 'yes';
      }),
  );
  const questions: TableQuestions = new TableQuestions(
    store,
    place,
    question => {
      if (!question) return;
      asked.push(question);
      void (reply === 'yes' && question.kind === 'ask'
        ? question.allow().then(() => question.answer(true))
        : question.answer(false));
    },
    subject => appReads(store, place, consent).allows(subject),
  );
  const changes = appChanges(store, DRIVE, APP, questions);
  const ask = (op: string, extra: object) =>
    handleRequest(
      store,
      APP,
      DRIVE,
      { __atomic: true, id: 1, op, ...extra } as HostRequest,
      undefined,
      undefined,
      changes,
      undefined,
      undefined,
      consent,
      questions,
    );

  return { ask, asked, askedToRead, granted };
}

const water = { subject: ROW, propVals: { [DAYS]: 3 } };
const writersOf = (subject: string) => records[subject][p.write] ?? [];

beforeEach(() => {
  records = drive();
  sent = [];
  maker.current = ME;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const isWrite = String(url).endsWith('/app-write');
      if (isWrite) sent.push(JSON.parse(init!.body as string));

      return {
        ok: true,
        json: async () => (isWrite ? { subject: ROW } : { agent: AGENT }),
        text: async () => '',
      } as Response;
    }),
  );
});

describe.each([
  ['a drive no server hosts', true],
  ['a hosted drive', false],
])('the question for a table of the person, in %s', (_name, unhosted) => {
  it('is asked once, names the table and its place, and lets the write go on', async () => {
    const { ask, asked } = opened(storeOf(unhosted));
    // Two at once: one question.
    await Promise.all([ask('save', water), ask('save', water)]);
    await ask('create', { parent: TABLE, isA: [PLANT] });
    await ask('destroy', { subject: ROW });

    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      kind: 'ask',
      table: TABLE,
      title: 'Mijn planten',
      place: 'Thuis / Tuin',
    });
    expect(writersOf(TABLE)).toEqual([AGENT]);
    if (unhosted) expect(sent).toEqual([]);
    else
      expect(sent.map(each => each.op)).toEqual([
        'save',
        'save',
        'create',
        'destroy',
      ]);

    // Opened again, on another device even: the right is on the table.
    records[ROW] = drive()[ROW];
    const later = opened(storeOf(unhosted));
    await later.ask('save', water);
    expect(later.asked).toEqual([]);
  });

  it('answers no with a refusal, and asks again only when the app is opened again', async () => {
    const store = storeOf(unhosted);
    const { ask, asked } = opened(store, 'no');
    for (let i = 0; i < 3; i++)
      await expect(ask('save', water)).rejects.toThrow(
        'does not let this app change this table',
      );

    expect(asked).toHaveLength(1);
    expect(writersOf(TABLE)).toEqual([]);
    expect(records[ROW][DAYS]).toBeUndefined();
    expect(sent).toEqual([]);

    const again = opened(store);
    await again.ask('save', water);
    expect(again.asked).toHaveLength(1);
  });

  it('is refused again after it was taken back', async () => {
    const store = storeOf(unhosted);
    const { ask, asked } = opened(store);
    await ask('save', water);
    await revokeAppTable(store, { drive: DRIVE, app: APP, table: TABLE });

    expect(writersOf(TABLE)).toEqual([]);
    await expect(ask('save', water)).rejects.toThrow('only write its own data');
    expect(asked).toHaveLength(1);
  });

  it('looks nothing up on another server to refuse a write there', async () => {
    const store = storeOf(unhosted);
    const looked = vi.spyOn(store, 'getResource');
    const { ask, asked } = opened(store);
    const there = 'https://evil.example/x?q=secret';

    for (const [op, extra] of [
      ['save', { subject: there, propVals: { [p.name]: 'x' } }],
      ['destroy', { subject: there }],
      ['create', { parent: there, isA: [PLANT] }],
      ['setMarkdown', { subject: there, markdown: 'x' }],
    ] as const)
      await expect(ask(op, extra), op).rejects.toThrow('its own data');

    expect(looked.mock.calls.flat()).not.toContain(there);
    expect(asked).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('is never asked for anything but rows', async () => {
    const { ask, asked } = opened(storeOf(unhosted));

    for (const [op, extra] of [
      ['save', { subject: TABLE, propVals: { [p.name]: 'x' } }],
      ['save', { subject: PLANT, propVals: { [p.name]: 'x' } }],
      ['save', { subject: 'did:ad:board', propVals: { [p.name]: 'x' } }],
      ['save', { subject: 'did:ad:document', propVals: { [p.name]: 'x' } }],
      ['save', { subject: ROW, propVals: { [p.write]: [AGENT] } }],
      ['save', { subject: ROW, propVals: {}, remove: [p.read] }],
      ['save', { subject: ROW, propVals: { [p.parent]: APP } }],
      ['create', { parent: TABLE, isA: [dataBrowser.classes.view] }],
      ['create', { parent: 'did:ad:garden', isA: [PLANT] }],
      ['create', { parent: TABLE, isA: [PLANT], propVals: { [p.read]: [ME] } }],
      ['destroy', { subject: TABLE }],
      ['destroy', { subject: DRIVE }],
      ['save', { subject: AGENT, propVals: { [p.name]: 'x' } }],
    ] as const)
      await expect(ask(op, extra), JSON.stringify(extra)).rejects.toThrow(
        'its own data',
      );

    expect(asked).toEqual([]);
    expect(writersOf(TABLE)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('asks once for all rows of an apply, and undoes them', async () => {
    const { ask, asked } = opened(storeOf(unhosted));
    const intents = [
      { op: 'set', subject: ROW, set: { [DAYS]: 9 } },
      { op: 'create', localId: 'a', parent: TABLE, isA: [PLANT], set: {} },
    ];

    if (!unhosted) {
      await ask('apply', { intents });
      expect(sent).toHaveLength(2);
    } else {
      const { subjects } = (await ask('apply', { intents })) as {
        subjects: Record<string, string>;
      };
      expect(records[ROW][DAYS]).toBe(9);
      expect(records[subjects.a][p.parent]).toBe(TABLE);
      await ask('undo', {});
      expect(records[ROW][DAYS]).toBeUndefined();
      expect(records[subjects.a]).toBeUndefined();
    }

    expect(asked).toHaveLength(1);
  });

  it('writes nothing of an apply when a part of it is not a row', async () => {
    const { ask, asked } = opened(storeOf(unhosted));
    await expect(
      ask('apply', {
        intents: [
          { op: 'set', subject: APP, set: { [DAYS]: 1 } },
          { op: 'set', subject: TABLE, set: { [p.name]: 'x' } },
        ],
      }),
    ).rejects.toThrow('only write its own data');
    expect(asked).toEqual([]);
    expect(records[APP][DAYS]).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('is not asked of who may not change the table: they hear why', async () => {
    maker.current = key('C');
    records[APP][p.write] = [AGENT, key('C')];
    const noRights = opened(storeOf(unhosted, key('C')));
    await expect(noRights.ask('save', water)).rejects.toThrow(
      'cannot change this table either',
    );
    expect(noRights.asked.map(each => each.kind)).toEqual(['no-rights']);

    // They made it, I use it.
    const notMine = opened(storeOf(unhosted));
    await expect(notMine.ask('save', water)).rejects.toThrow(
      'Only the person who made this app',
    );
    expect(notMine.asked.map(each => each.kind)).toEqual(['not-maker']);
    expect(writersOf(TABLE)).toEqual([]);
  });

  it('is not asked by an app from a catalog, nor one another app made', async () => {
    const store = storeOf(unhosted);
    records[APP]['did:ad:p-catalog'] = 'pets';
    const { ask, asked } = opened(store);
    // Nor can it take that away from itself.
    for (const extra of [
      { propVals: { 'did:ad:p-catalog': 'x' } },
      { propVals: {}, remove: ['did:ad:p-catalog'] },
    ])
      await expect(ask('save', { subject: APP, ...extra })).rejects.toThrow(
        'what is installed',
      );
    await expect(ask('save', water)).rejects.toThrow(
      'once they add it as a tab',
    );

    delete records[APP]['did:ad:p-catalog'];
    records['did:ad:outer'] = {
      [p.parent]: DRIVE,
      [p.isA]: ['did:ad:c-app'],
    };
    records[APP][p.parent] = 'did:ad:outer';
    await expect(opened(store).ask('save', water)).rejects.toThrow(
      'once they add it as a tab',
    );
    expect(asked).toEqual([]);
  });

  it.runIf(unhosted)(
    'says what works for an app without an identity of its own',
    async () => {
      const store = storeOf(unhosted);
      delete records[AGENT];
      records[APP][p.write] = [];
      records[APP][p.read] = [];
      const { ask, asked } = opened(store);
      await expect(ask('save', water)).rejects.toThrow(
        'once they add it as a tab',
      );
      expect(asked).toEqual([]);
    },
  );

  it("never changes an app's own rights, place or origin", async () => {
    const store = storeOf(unhosted);
    records[APP]['did:ad:p-catalog'] = 'pets';
    const before = structuredClone(records[APP]);
    const { ask } = opened(store);

    for (const [property, value] of [
      [p.write, [AGENT, ME]],
      [p.read, []],
      ['https://atomicdata.dev/properties/append', [ME]],
      [p.parent, 'did:ad:garden'],
      ['did:ad:p-catalog', 'x'],
    ] as const)
      for (const subject of [APP, `${APP}?from=x`])
        for (const [op, extra] of [
          ['save', { subject, propVals: { [property]: value } }],
          ['save', { subject, propVals: {}, remove: [property] }],
          [
            'apply',
            { intents: [{ op: 'set', subject, set: { [property]: value } }] },
          ],
        ] as const)
          await expect(ask(op, extra), JSON.stringify(extra)).rejects.toThrow(
            /only the person does|what is installed|outside its own data|only write its own data/,
          );

    expect(records[APP]).toEqual(before);
    // `save` sends the values before what it takes away: here there are none.
    expect(sent.filter(each => each.op !== 'save')).toEqual([]);
    expect(sent.flatMap(each => Object.keys(each.propVals ?? {}))).toEqual([]);
    sent.length = 0;

    // The rest is its own, also when its rights come along unchanged.
    await ask('save', {
      subject: APP,
      propVals: { [p.name]: 'Gieter', [p.write]: [AGENT] },
    });
    if (unhosted) expect(records[APP][p.name]).toBe('Gieter');
    else expect(sent).toHaveLength(1);
  });

  it('is not asked for a table of another drive', async () => {
    records['did:ad:elsewhere'] = {
      [p.isA]: [server.classes.drive],
      [p.write]: [ME],
    };
    records[TABLE][p.parent] = 'did:ad:elsewhere';
    const { ask, asked } = opened(storeOf(unhosted));
    await expect(ask('save', water)).rejects.toThrow('only write its own data');
    expect(asked).toEqual([]);
  });
});

describe('a yes in a drive no server hosts', () => {
  it('is for rows, not for the table, its views or its rights', async () => {
    const { ask } = opened(storeOf(true));
    await ask('save', water);

    for (const [op, extra, why] of [
      ['save', { subject: TABLE, propVals: { [p.name]: 'x' } }, 'the table'],
      ['destroy', { subject: TABLE }, 'the table itself'],
      ['destroy', { subject: 'did:ad:board' }, 'the table itself'],
      ['save', { subject: ROW, propVals: { [p.write]: [ME] } }, 'own data'],
      ['save', { subject: ROW, propVals: { [p.parent]: APP } }, 'own data'],
      ['save', { subject: ROW, propVals: { [p.parent]: DRIVE } }, 'own data'],
    ] as const)
      await expect(ask(op, extra), JSON.stringify(extra)).rejects.toThrow(why);

    // Its own tab keeps the settings of that tab.
    records['did:ad:board'][dataBrowser.properties.viewKind] = APP;
    await ask('save', {
      subject: 'did:ad:board',
      propVals: { [DAYS]: 1 },
    });
    expect(records['did:ad:board'][DAYS]).toBe(1);
  });

  it('is not asked by an app that has no agent of its own', async () => {
    records['did:ad:inner'] = {
      [p.parent]: TABLE,
      [p.isA]: ['did:ad:c-app'],
    };
    const store = storeOf(true);
    const asked: TableQuestion[] = [];
    const questions = new TableQuestions(
      store,
      { drive: DRIVE, app: 'did:ad:inner' },
      question => question && asked.push(question),
      async () => true,
    );
    await expect(
      handleRequest(
        store,
        'did:ad:inner',
        DRIVE,
        { __atomic: true, id: 1, op: 'save', ...water } as HostRequest,
        undefined,
        undefined,
        appChanges(store, DRIVE, 'did:ad:inner', questions),
        undefined,
        undefined,
        undefined,
        questions,
      ),
    ).rejects.toThrow();
    expect(asked).toEqual([]);
  });

  it('lets an app make another one in its own data only', async () => {
    const { ask } = opened(storeOf(true));
    await ask('save', water);
    const isA = ['did:ad:c-app'];
    await expect(ask('create', { parent: TABLE, isA })).rejects.toThrow(
      'another app in its own data',
    );
    await expect(
      ask('save', { subject: ROW, propVals: { [p.isA]: isA } }),
    ).rejects.toThrow();
    await ask('create', { parent: APP, isA });
  });

  it('goes to the agent the app was made with, never to a person', async () => {
    const store = storeOf(true);
    expect(await tableAgentOf(store, { drive: DRIVE, app: APP })).toBe(AGENT);

    // A person can be named in the rights of an app as well.
    records[APP][p.write] = [AGENT, ME];
    expect(await tableAgentOf(store, { drive: DRIVE, app: APP })).toBe(AGENT);
    await expect(
      opened(store, 'no').ask('save', {
        subject: 'did:ad:document',
        propVals: { [DAYS]: 1 },
      }),
    ).rejects.toThrow('only write its own data');
  });
});

it('tells the check of an app which tables the person is asked about', async () => {
  records['did:ad:script'] = {};
  records[APP]['did:ad:p-entry'] = 'did:ad:script';
  records['did:ad:p-entry'] = { [p.shortname]: 'entrypoint' };
  records['did:ad:p-source'] = { [p.shortname]: 'plugin-source' };
  records['did:ad:script']['did:ad:p-source'] = `const t = '${TABLE}';`;
  (records['did:ad:ontology'][p.properties] as string[]).push(
    'did:ad:p-entry',
    'did:ad:p-source',
  );
  const known = await readCheckedApp(storeOf(true), APP, DRIVE);
  expect(known.outside).toEqual([
    { table: TABLE, rowClass: PLANT, writable: false, asks: true },
  ]);

  maker.current = key('C');
  expect(
    (await readCheckedApp(storeOf(true), APP, DRIVE)).outside,
  ).toMatchObject([{ asks: false }]);
});

describe.each([
  ['a drive no server hosts', true],
  ['a hosted drive', false],
])('reading and changing a table, in %s', (_name, unhosted) => {
  beforeEach(() => localStorage.clear());
  const willChange = () => saveChangesSeen(APP, [TABLE], { fresh: true });

  it('is one question for an app that does both', async () => {
    willChange();
    const { ask, asked, askedToRead } = opened(storeOf(unhosted));
    await ask('get', { subject: ROW });
    await ask('save', water);

    expect(asked).toMatchObject([{ kind: 'ask', table: TABLE, reads: true }]);
    expect(askedToRead).toEqual([]);

    // The right on the table is enough to read it, on another device too.
    const later = opened(storeOf(unhosted));
    await expect(later.ask('get', { subject: ROW })).resolves.toMatchObject({
      subject: ROW,
    });
    expect([later.asked, later.askedToRead]).toEqual([[], []]);
  });

  it('asks an app that only reads for nothing more', async () => {
    const { ask, asked, askedToRead } = opened(storeOf(unhosted));
    await ask('get', { subject: ROW });
    expect(asked).toEqual([]);
    expect(askedToRead).toEqual([TABLE]);
    expect(writersOf(TABLE)).toEqual([]);

    // When it changes a row after all, that is a question of its own.
    await ask('save', water);
    expect(asked).toMatchObject([{ reads: false }]);
  });

  it('is refused as a whole, and once', async () => {
    willChange();
    const { ask, asked, askedToRead } = opened(storeOf(unhosted), 'no');
    for (const [op, extra] of [
      ['get', { subject: ROW }],
      ['save', water],
      ['get', { subject: TABLE }],
    ] as const)
      await expect(ask(op, extra), op).rejects.toMatchObject({
        code: 'forbidden',
      });

    expect(asked).toHaveLength(1);
    expect(askedToRead).toEqual([]);
    expect(writersOf(TABLE)).toEqual([]);
  });

  it('ends for both when it is taken back', async () => {
    willChange();
    const store = storeOf(unhosted);
    const { ask, asked, askedToRead, granted } = opened(store);
    await ask('get', { subject: ROW });
    await revokeAppTable(store, { drive: DRIVE, app: APP, table: TABLE });

    // It asks, for reading only: the yes from before opens nothing.
    await ask('get', { subject: ROW });
    expect(asked).toHaveLength(1);
    expect(askedToRead).toEqual([TABLE]);
    granted.length = 0;
    await expect(ask('save', water)).rejects.toThrow('only write its own data');
  });

  it('asks only for reading when the person cannot give more', async () => {
    willChange();
    maker.current = key('C');
    const { ask, asked, askedToRead } = opened(storeOf(unhosted));
    await ask('get', { subject: ROW });
    expect(asked).toEqual([]);
    expect(askedToRead).toEqual([TABLE]);
  });

  it('tells a refused app nothing about the table', async () => {
    willChange();
    const { ask } = opened(storeOf(unhosted), 'no');
    const error = await ask('save', water).then(
      () => '',
      (e: Error) => e.message,
    );
    expect(error).toContain('does not let');
    expect(error).not.toContain('Mijn planten');
  });
});
