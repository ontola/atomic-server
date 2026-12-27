// @vitest-environment jsdom
// @wc-ignore-file
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collections,
  core,
  dataBrowser,
  Datatype,
  forms,
  NativeClientDb,
  Resource,
  server,
  Store,
  urls,
} from '@tomic/react';
import { runViewQuery } from '@helpers/extensions/viewQuery';
import { runViewSearch } from '@helpers/extensions/viewSearch';
import { readConsent, type ReadConsent } from './appReads';
import { handleRequest, type HostRequest } from './hostStore';

const appAgentOf = vi.hoisted(() => vi.fn());
const destinationTablesFor = vi.hoisted(() => vi.fn());
vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  destinationTablesFor,
}));
vi.mock('./appAgent', async original => ({
  ...(await original<typeof import('./appAgent')>()),
  appAgentOf,
}));
vi.mock('@tomic/lib', async original => ({
  ...(await original<typeof import('@tomic/lib')>()),
  readSchema: async () => ({ properties: { 'app-data': 'urn:app-data' } }),
}));
vi.mock('@helpers/extensions/viewQuery', async original => ({
  ...(await original<typeof import('@helpers/extensions/viewQuery')>()),
  runViewQuery: vi.fn(async () => []),
}));
vi.mock('@helpers/extensions/viewSearch', async original => ({
  ...(await original<typeof import('@helpers/extensions/viewSearch')>()),
  runViewSearch: vi.fn(async () => []),
}));

const { isA, parent, read, write, name } = core.properties;
const ME = 'atomic:agent:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const APP_AGENT = 'atomic:agent:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const DRIVE = 'atomic:drive';
const APP = 'atomic:app';
const MINE = 'atomic:mine';
const OTHER_DRIVE = 'atomic:otherDrive';
const TABLE = 'atomic:table';
const ROW = 'atomic:row';
const ROW_2 = 'atomic:row2';
const NOTE = 'atomic:note';
const CLASS = 'atomic:class';

let store: Store;
let unhosted: boolean;

function add(subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as never);
  resource.loading = false;
  store.addResource(resource, { skipCommitCompare: true });

  return resource;
}

beforeEach(() => {
  unhosted = false;
  destinationTablesFor.mockReset().mockResolvedValue(undefined);
  appAgentOf.mockReset().mockResolvedValue(APP_AGENT);
  vi.mocked(runViewQuery).mockReset().mockResolvedValue([]);
  vi.mocked(runViewSearch).mockReset().mockResolvedValue([]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{"markdown":"secret"}')),
  );

  vi.spyOn(console, 'warn').mockReset().mockReturnValue(undefined);
  store = new Store({ serverUrl: 'http://localhost:9883' });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: ME } as never);
  vi.spyOn(store, 'isUnhostedDrive').mockImplementation(() => unhosted);
  vi.spyOn(store, 'isUnhostedSubject').mockImplementation(() => unhosted);
  const known = store.getResource.bind(store);
  vi.spyOn(store, 'getResource').mockImplementation((async (
    subject: string,
  ) => {
    if (store.resources.get(subject)) return known(subject);
    const missing = new Resource(subject);
    missing.setError(new Error('Not found'));

    return missing;
  }) as never);

  add(DRIVE, { [isA]: [server.classes.drive], [write]: [ME] });
  add(APP, { [parent]: DRIVE, [name]: 'App' });
  add(MINE, { [parent]: APP });
  add(OTHER_DRIVE, {
    [isA]: [server.classes.drive],
    [write]: [ME],
    [read]: [ME],
  });
  add(TABLE, {
    [parent]: OTHER_DRIVE,
    [isA]: [dataBrowser.classes.table],
    [core.properties.classtype]: CLASS,
  });
  add(ROW, { [parent]: TABLE, [name]: 'secret' });
  add(ROW_2, { [parent]: TABLE });
  add(NOTE, { [parent]: OTHER_DRIVE, [name]: 'secret' });
  add(CLASS, { [isA]: [core.classes.class], [parent]: OTHER_DRIVE });
});

/** A person who answers `yes` to what is in `allow`, and what they were asked. */
function person(allow: string[] = []) {
  const granted: string[] = [];
  const asked: string[] = [];
  const contacts: string[] = [];
  const consent = readConsent(
    () => granted,
    async root => {
      asked.push(root);
      if (allow.includes(root)) granted.push(root);

      return allow.includes(root);
    },
    {
      granted: () => contacts,
      ask: async origin => {
        asked.push(origin);
        if (allow.includes(origin)) contacts.push(origin);

        return allow.includes(origin);
      },
    },
  );

  return { consent, granted, asked, contacts };
}

const run = (
  op: string,
  args: object,
  consent?: ReadConsent,
  on: { table?: string; pageOf?: string } = {},
) =>
  handleRequest(
    store,
    APP,
    DRIVE,
    { __atomic: true, id: 1, op, ...args } as HostRequest,
    on.table,
    undefined,
    undefined,
    undefined,
    on.pageOf,
    consent,
  );

const children = (of: string) => ({ property: parent, value: of });

describe.each([false, true])('in a drive, unhosted: %s', without => {
  beforeEach(() => {
    unhosted = without;
  });

  it.each(['get', 'readFile', 'getMarkdown', 'readMarkdown'])(
    '%s refuses what is in another drive, and asks once for its table',
    async op => {
      const { consent, asked } = person();

      for (const subject of [ROW, ROW_2, ROW])
        await expect(run(op, { subject }, consent)).rejects.toMatchObject({
          code: 'forbidden',
        });
      expect(asked).toEqual([TABLE]);
      expect(fetch).not.toHaveBeenCalledWith(
        expect.stringContaining('markdown'),
        expect.anything(),
      );
    },
  );

  it('get reads it once the person allows it, and no more once they stop', async () => {
    const { consent, granted, asked } = person([TABLE]);

    await expect(run('get', { subject: ROW }, consent)).resolves.toMatchObject({
      title: 'secret',
    });
    await expect(
      run('get', { subject: ROW_2 }, consent),
    ).resolves.toBeDefined();
    expect(asked).toEqual([TABLE]);
    // Next to the table, not in it.
    await expect(run('get', { subject: NOTE }, consent)).rejects.toThrow();
    expect(asked).toEqual([TABLE, NOTE]);

    granted.length = 0;
    await expect(
      run('get', { subject: ROW }, person().consent),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('getMany answers its own, and one question for all of the rest', async () => {
    const { consent, asked } = person();
    const result = (await run(
      'getMany',
      { subjects: [MINE, ROW, ROW_2] },
      consent,
    )) as Array<Record<string, unknown>>;

    expect(result[0].subject).toBe(MINE);
    expect(result[0].error).toBeUndefined();
    expect(result.slice(1).map(r => !!r.error && !r.props)).toEqual([
      true,
      true,
    ]);
    expect(asked).toEqual([TABLE]);
  });

  it('getMany leaves the rest out, without a question, when it is unasked', async () => {
    const { consent, granted, asked } = person();
    const unasked = () =>
      run(
        'getMany',
        { subjects: [MINE, ROW], unasked: true },
        consent,
      ) as Promise<Array<Record<string, unknown>>>;
    const [mine, row] = await unasked();

    expect(mine.error).toBeUndefined();
    expect(row).toMatchObject({ subject: ROW, error: expect.any(String) });
    expect(row).not.toHaveProperty('title');
    expect(row).not.toHaveProperty('props');
    expect(asked).toEqual([]);

    // Once the person allowed it, it is read.
    granted.push(TABLE);
    expect((await unasked())[1].error).toBeUndefined();
  });

  it('query asks for the parent it lists, and leaves other finds out', async () => {
    vi.mocked(runViewQuery).mockResolvedValue([ROW, MINE]);
    const { consent, asked } = person();

    await expect(run('query', children(TABLE), consent)).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(runViewQuery).not.toHaveBeenCalled();
    expect(asked).toEqual([TABLE]);

    const byClass = { property: isA, value: CLASS };
    expect(await run('query', byClass, consent)).toEqual([MINE]);
    expect(await run('query', byClass, consent)).toEqual([MINE]);
    expect(asked).toEqual([TABLE]);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('search leaves out what the app may not read', async () => {
    vi.mocked(runViewSearch).mockResolvedValue([ROW, MINE, NOTE]);
    const { consent, asked } = person();

    expect(await run('search', { text: 'secret' }, consent)).toEqual([MINE]);
    expect(asked).toEqual([]);
  });

  it('data does not tell what is in a table the app points itself at', async () => {
    add(APP, { [parent]: DRIVE, 'urn:app-data': TABLE });
    const { consent, asked } = person();

    await expect(run('data', {}, consent)).rejects.toMatchObject({
      code: 'forbidden',
    });
    // Pointing at it does not make it the app's own either.
    await expect(run('get', { subject: ROW }, consent)).rejects.toThrow();
    expect(asked).toEqual([TABLE]);
  });

  it('reads the table of its tab, and the page it shows', async () => {
    const { consent, asked } = person();

    await run('get', { subject: ROW }, consent, { table: TABLE });
    await run('get', { subject: NOTE }, consent, { pageOf: NOTE });
    expect(asked).toEqual([]);
    await expect(
      run('get', { subject: NOTE }, consent, { table: TABLE }),
    ).rejects.toThrow();
  });

  it('reads schema by its id, but gets no list of it', async () => {
    vi.mocked(runViewQuery).mockResolvedValue([CLASS]);
    const { consent, asked } = person();

    await expect(
      run('get', { subject: CLASS }, consent),
    ).resolves.toBeDefined();
    expect(
      await run('query', { property: isA, value: core.classes.class }, consent),
    ).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('does not take a resource for its own because that names the app', async () => {
    // Links to the app or its schema say nothing: only the parent does.
    add(ROW, { [parent]: TABLE, [isA]: [CLASS], 'atomic:link': APP });
    // And its own resource can claim any agent, so that is not believed.
    add(APP, {
      [parent]: DRIVE,
      [server.properties.pluginAgent]: ME,
      [write]: [ME],
    });

    await expect(
      run('get', { subject: ROW }, person().consent),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('a missing resource is its own error, not a question', async () => {
    const { consent, asked } = person();

    await expect(
      run('get', { subject: 'atomic:gone' }, consent),
    ).rejects.toThrow('Not found');
    expect(asked).toEqual([]);
  });

  it('an ancestor nobody can read puts nothing in reach', async () => {
    add('atomic:orphan', { [parent]: 'atomic:gone' });
    const { consent, asked } = person();

    await expect(
      run('get', { subject: 'atomic:orphan' }, consent),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(asked).toEqual(['atomic:orphan']);
  });

  it('reads what is public', async () => {
    add(NOTE, { [parent]: OTHER_DRIVE, [read]: [urls.instances.publicAgent] });

    await expect(run('get', { subject: NOTE })).resolves.toBeDefined();
  });

  it('gives what a resource of the app stores, not what a server counts over others', async () => {
    const { consent, asked } = person();
    const { properties: c, classes } = collections;
    const summary = forms.properties.formSubmissionSummary;
    add('atomic:list', {
      [parent]: APP,
      [name]: 'List',
      [isA]: [classes.collection],
      [c.property]: parent,
      [c.value]: TABLE,
      [c.members]: [ROW],
      [c.totalMembers]: 1,
      [c.totalMembersIsLowerBound]: false,
      [c.totalPages]: 1,
      [c.aggregates]: [{ function: 'max', value: 7 }],
    });
    add('atomic:form', { [parent]: APP, [summary]: { sample: 'secret' } });
    const stored = {
      [parent]: APP,
      [name]: 'List',
      [isA]: [classes.collection],
      [c.property]: parent,
      [c.value]: TABLE,
    };

    await expect(
      run('get', { subject: 'atomic:list' }, consent),
    ).resolves.toEqual({
      subject: 'atomic:list',
      title: 'List',
      propVals: stored,
    });
    const answers = (await run(
      'getMany',
      { subjects: ['atomic:list', 'atomic:form'] },
      consent,
    )) as { props: object }[];
    expect(answers.map(a => a.props)).toEqual([stored, { [parent]: APP }]);
    expect(asked).toEqual([]);
  });

  it('refuses without anyone to ask', async () => {
    await expect(run('get', { subject: ROW })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});

it('reads the tables made together with that of its tab, if they are really there', async () => {
  const PLUGIN = 'atomic:plugin';
  const entry = (table: string) => ({ table, rowClass: CLASS });
  const TOGETHER = 'atomic:statements';
  destinationTablesFor.mockResolvedValue({
    rows: entry(TABLE),
    statements: entry(TOGETHER),
    // The list can be written by an app, which can name anything.
    forged: entry(NOTE),
  });
  add(PLUGIN, { [parent]: OTHER_DRIVE });
  add(TABLE, { [parent]: PLUGIN, [isA]: [dataBrowser.classes.table] });
  add(TOGETHER, { [parent]: PLUGIN, [isA]: [dataBrowser.classes.table] });
  const on = { table: TABLE };

  await expect(
    run('get', { subject: TOGETHER }, undefined, on),
  ).resolves.toBeDefined();
  await expect(run('get', { subject: NOTE }, undefined, on)).rejects.toThrow();
  await expect(run('get', { subject: TOGETHER })).rejects.toThrow();
});

it("reads what names the app's agent, as its server says it", async () => {
  add(TABLE, { [parent]: OTHER_DRIVE, [write]: [APP_AGENT] });
  await expect(run('get', { subject: ROW })).resolves.toBeDefined();
});

it('never takes the person for the agent of the app', async () => {
  appAgentOf.mockResolvedValue(ME);
  await expect(run('get', { subject: ROW })).rejects.toMatchObject({
    code: 'forbidden',
  });
});

it('an Installation on a server does not name its own agent for reads', async () => {
  add(APP, {
    [parent]: DRIVE,
    [isA]: [server.classes.installation],
    [server.properties.pluginAgent]: 'atomic:agent:someoneElse',
    [server.properties.installationStatus]: 'active',
  });
  add(TABLE, { [parent]: OTHER_DRIVE, [write]: ['atomic:agent:someoneElse'] });
  await expect(run('get', { subject: ROW })).rejects.toThrow();
});

describe.each([false, true])('another server, unhosted: %s', without => {
  const API = 'https://api.example.com';
  const requested = () =>
    vi
      .mocked(store.getResource)
      .mock.calls.map(([subject]) => subject)
      .filter(subject => !subject.startsWith('atomic:'));

  beforeEach(() => {
    unhosted = without;
  });

  it.each<[string, object]>([
    ['get', { subject: `${API}/a` }],
    ['get', { subject: `http://localhost:9883/path?path=${API}/a` }],
    ['getMany', { subjects: [`${API}/a`, `${API}/b`] }],
    ['readFile', { subject: `${API}/a` }],
    ['getMarkdown', { subject: `${API}/a` }],
    ['readMarkdown', { subject: `${API}/a` }],
    ['query', { property: parent, value: `${API}/a` }],
    ['query', { property: `${API}/a`, value: 'x' }],
    ['query', { filters: [{ property: `${API}/a`, value: 'x' }] }],
    ['query', { class: `${API}/a` }],
    ['search', { text: 'x', parents: [`${API}/a`] }],
    ['create', { isA: [`${API}/a`], propVals: {} }],
    ['create', { isA: [`${API}/a`] }],
    ['create', { propVals: { [`${API}/a`]: 'x' } }],
    ['save', { subject: MINE, propVals: { [`${API}/a`]: 'x' } }],
    ['apply', { intents: [{ op: 'create', set: { [`${API}/a`]: 'x' } }] }],
    ...[
      server.properties.downloadUrl,
      dataBrowser.properties.icon,
      dataBrowser.properties.image,
      dataBrowser.properties.imageUrl,
      dataBrowser.properties.coverImage,
      forms.properties.coverImage,
    ].map((shown): [string, object] => [
      'create',
      { propVals: { [shown]: `${API}/a` } },
    ]),
    [
      'save',
      {
        subject: MINE,
        propVals: { [server.properties.downloadUrl]: `${API}/a` },
      },
    ],
    [
      'apply',
      {
        intents: [
          {
            op: 'save',
            subject: MINE,
            set: { [dataBrowser.properties.icon]: `${API}/a` },
          },
        ],
      },
    ],
    // Whichever of the two the write is made from.
    ...[{ [dataBrowser.properties.icon]: `${API}/a` }, { [`${API}/a`]: 'x' }]
      .flatMap(set => [
        { propVals: {}, set },
        { propVals: set, set: {} },
      ])
      .map((values): [string, object] => [
        'apply',
        { intents: [{ op: 'set', subject: MINE, ...values }] },
      ]),
  ])('%s %j asks before anything is fetched', async (op, args) => {
    const { consent, asked } = person();
    const answer = await run(op, args, consent).catch(e => e);

    if (op === 'getMany')
      expect(answer).toEqual([
        expect.objectContaining({ error: expect.stringContaining('contact') }),
        expect.objectContaining({ error: expect.stringContaining('contact') }),
      ]);
    else expect(answer).toMatchObject({ code: 'forbidden' });
    expect(asked).toEqual([API]);
    expect(requested()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('contacts none for what nobody asked for', async () => {
    const { consent, asked } = person();

    expect(
      await run('getMany', { subjects: [`${API}/a`], unasked: true }, consent),
    ).toEqual([expect.objectContaining({ error: expect.any(String) })]);
    await expect(
      run('get', { subject: `${API}/a`, unasked: true }, consent),
    ).rejects.toThrow();
    expect(asked).toEqual([]);
    expect(requested()).toEqual([]);
  });

  it('takes an address without a scheme for what it is', async () => {
    const { consent, asked } = person();

    await expect(
      run('get', { subject: '//api.example.com/a' }, consent),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(asked).toEqual(['http://api.example.com']);
  });

  it('writes nowhere there, so that is no question', async () => {
    const { consent, asked } = person();

    for (const [op, args] of [
      ['save', { subject: `${API}/a`, propVals: { [name]: 'x' } }],
      ['create', { parent: `${API}/a`, propVals: { [name]: 'x' } }],
    ] as const)
      await expect(run(op, args, consent)).rejects.toThrow();
    expect(asked).toEqual([]);
    expect(requested()).toEqual([]);
  });

  it.each([server.properties.downloadUrl, dataBrowser.properties.imageUrl])(
    'asks before it saves an address in %s, also of a resource on this device',
    async property => {
      const { consent, asked } = person();
      add(`${API}/stored`, { [parent]: APP });

      await expect(
        run('create', { propVals: { [property]: `${API}/stored` } }, consent),
      ).rejects.toMatchObject({ code: 'forbidden' });
      expect(asked).toEqual([API]);
    },
  );

  const column = (datatype: string) => {
    const subject = `atomic:column-${datatype.split('/').pop()}`;
    add(subject, {
      [parent]: APP,
      [isA]: [core.classes.property],
      [core.properties.shortname]: 'column',
      [core.properties.description]: 'A column',
      [core.properties.datatype]: datatype,
    });

    return subject;
  };

  const IMAGE = `![a](${API}/a.png)`;

  it.each<[string, string | undefined, unknown]>([
    ['a relation', Datatype.ATOMIC_URL, `${API}/a`],
    ['a relation without a scheme', Datatype.ATOMIC_URL, '//api.example.com/a'],
    [
      'a relation to an endpoint that looks it up',
      Datatype.ATOMIC_URL,
      `/path?path=${API}/a`,
    ],
    // Sent as JSON, this is text again.
    ['a boxed text', Datatype.ATOMIC_URL, new String(`${API}/a`)],
    ['a list', Datatype.RESOURCEARRAY, [MINE, `${API}/a`]],
    ['a list as JSON', Datatype.RESOURCEARRAY, `["${API}/a"]`],
    [
      'a list as JSON with escapes',
      Datatype.RESOURCEARRAY,
      '["https:\\u002f/api.example.com/a"]',
    ],
    ['a picture', Datatype.MARKDOWN, `Look: ${IMAGE}`],
    ['a picture in HTML', Datatype.MARKDOWN, `<p><img src="${API}/a.png"></p>`],
    [
      'a mention',
      Datatype.MARKDOWN,
      `[@id="https:/api.example.com/a" label="a"]`,
    ],
    ['a link in an unknown property', undefined, `${API}/a`],
    ['a nested link in an unknown property', undefined, { a: [`${API}/a`] }],
    ['a picture in an unknown property', undefined, IMAGE],
  ])('asks before it saves %s, and saves nothing', async (_, type, value) => {
    const values = { [type ? column(type) : 'atomic:unknown']: value };
    const made = vi.spyOn(store, 'newResource');
    const set = vi.spyOn(store.resources.get(MINE)!, 'set');

    for (const [op, args] of [
      ['create', { propVals: values }],
      ['save', { subject: MINE, propVals: values }],
      ['apply', { intents: [{ op: 'create', set: values }] }],
      // Whichever of the two the write is made from.
      ['apply', { intents: [{ op: 'set', set: {}, propVals: values }] }],
      ['apply', { intents: [{ op: 'set', set: values, propVals: {} }] }],
    ] as const) {
      const { consent, asked } = person();

      await expect(run(op, args, consent)).rejects.toMatchObject({
        code: 'forbidden',
      });
      expect(asked).toEqual([expect.stringMatching(/\/\/api\.example\.com$/)]);
    }

    expect(requested()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(made).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('asks before it saves a document with a picture', async () => {
    const { consent, asked } = person();

    await expect(
      run('setMarkdown', { subject: MINE, markdown: IMAGE }, consent),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(asked).toEqual([API]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('takes a boxed address for text, as it is once sent', async () => {
    const { consent, asked } = person();
    const address = new String(`${API}/a.png`);

    await expect(
      run(
        'create',
        { propVals: { [server.properties.downloadUrl]: address } },
        consent,
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(asked).toEqual([API]);
  });

  it('asks before it saves a collection of a class', async () => {
    const { consent, asked } = person();

    await expect(
      run(
        'create',
        { propVals: { [collections.properties.value]: `${API}/a` } },
        consent,
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(asked).toEqual([API]);
  });

  it('asks once for each server that the values of a write name', async () => {
    const { consent, asked } = person([API]);

    await run(
      'apply',
      {
        intents: [
          { op: 'create', set: { [column(Datatype.ATOMIC_URL)]: `${API}/a` } },
          { op: 'create', set: { [column(Datatype.MARKDOWN)]: IMAGE } },
          {
            op: 'create',
            set: { [column(Datatype.ATOMIC_URL)]: 'https://two.example.com/a' },
          },
        ],
      },
      consent,
    ).catch(() => {});
    expect(asked).toEqual([API, 'https://two.example.com']);
  });

  it('asks nothing for values that need no other server', async () => {
    const { consent, asked } = person();
    add(`${API}/stored`, { [parent]: APP });
    const relation = column(Datatype.ATOMIC_URL);
    const text = column(Datatype.MARKDOWN);

    for (const values of [
      { [relation]: `did:ad:gone?drive=${API}/drive` },
      { [relation]: 'local:other' },
      { [relation]: 'http://localhost:9883/a' },
      { [relation]: `${API}/stored` },
      // Terms in this build: a new column, a right, how a number looks.
      { [core.properties.datatype]: Datatype.STRING },
      { [read]: [urls.instances.publicAgent] },
      { [relation]: urls.instances.numberFormats.percentage },
      { [text]: '![a](/download/a.png) ![b](data:image/png;base64,AAAA)' },
    ])
      await run(
        'apply',
        { intents: [{ op: 'create', set: values }] },
        consent,
      ).then(undefined, e => expect(e.code).toBeUndefined());
    expect(asked).toEqual([]);
  });

  it('looks up no property when its value names no other server', async () => {
    const getProperty = vi.spyOn(store, 'getProperty');

    await run('apply', {
      intents: [
        {
          op: 'create',
          set: {
            'atomic:a': 'Hello, a 3 / 4 cup',
            'atomic:b': 12,
            'atomic:c': [ROW, MINE],
            'atomic:d': null,
          },
        },
      ],
    }).catch(() => {});
    expect(getProperty).not.toHaveBeenCalled();
  });

  it('saves a link without a question, as that is only shown', async () => {
    const { consent, asked } = person();
    const link = {
      [core.properties.description]: `[a](${API}/a) ${API}/b <${API}/c>`,
      [column(Datatype.STRING)]: IMAGE,
      [column(Datatype.URI)]: `${API}/a`,
      [column(Datatype.JSON)]: { a: `${API}/a` },
    };

    await run('create', { propVals: link }, consent).catch(() => {});
    await run('save', { subject: MINE, propVals: link }, consent).catch(
      () => {},
    );
    expect(asked).toEqual([]);
  });

  it('asks once for each host, and again when it is taken back', async () => {
    const { consent, asked, contacts } = person([API, `${API}/a`]);

    await expect(run('get', { subject: `${API}/a` }, consent)).rejects.toThrow(
      'Not found',
    );
    await run('get', { subject: `${API}/b?q=1` }, consent).catch(() => {});
    expect(asked).toEqual([API]);
    expect(requested()).toContain(`${API}/a`);

    contacts.length = 0;
    await run('get', { subject: `${API}/a` }, consent).catch(() => {});
    expect(asked).toEqual([API, API]);
  });

  it('does not ask for what needs no other server', async () => {
    const { consent, asked } = person();
    add(`${API}/stored`, { [parent]: APP });

    await run('get', { subject: `${API}/stored` }, consent);
    // Terms in this build, and an id that only says which drive it is in.
    for (const subject of [
      name,
      dataBrowser.classes.table,
      `did:ad:gone?drive=${API}/drive`,
      'http://localhost:9883/gone',
    ])
      await run('get', { subject }, consent).catch(() => {});
    expect(asked).toEqual([]);
  });

  it('asks in the Flutter app too, before the host contacts a server', async () => {
    const lookups: unknown[] = [];
    const db = new NativeClientDb({
      call: async (method, args) => {
        if (method === 'init') return true;
        if (method === 'getResourcesWithSnapshots')
          return (args[0] as string[]).map(() => ({}));
        if (method === 'outboxEntries') return [];
        if (method === 'fetchMissing') lookups.push(args[0]);

        return null;
      },
    });
    store = new Store({
      serverUrl: 'https://embed.invalid',
      connect: false,
      noServer: true,
    });
    store.setClientDb(db);
    await db.waitForInit();
    add(DRIVE, { [isA]: [server.classes.drive], [write]: [ME] });
    add(APP, { [parent]: DRIVE, [name]: 'App' });

    const refusing = person();
    await expect(
      run('get', { subject: `${API}/a?q=1` }, refusing.consent),
    ).rejects.toThrow('has not allowed');
    expect(refusing.asked).toEqual([API]);
    expect(lookups).toEqual([]);

    const allowing = person([API]);
    await run('get', { subject: `${API}/a?q=1` }, allowing.consent).catch(
      () => {},
    );
    expect(lookups).toEqual([`${API}/a?q=1`]);
  });

  it('asks for a shared vocabulary beyond what is in this build', async () => {
    const { consent, asked } = person();

    await run('get', { subject: `${name}?q=1` }, consent).catch(() => {});
    await run(
      'get',
      { subject: 'https://atomicdata.dev/not/in/this/build' },
      consent,
    ).catch(() => {});
    expect(asked).toEqual(['https://atomicdata.dev']);
  });
});

describe('readConsent', () => {
  it('asks one question at a time, and once for the same place', async () => {
    const answers: Array<(v: boolean) => void> = [];
    const ask = vi.fn(
      () => new Promise<boolean>(resolve => answers.push(resolve)),
    );
    const consent = readConsent(() => [], ask);
    const all = Promise.all(
      ['a', 'a', 'did:ad:b', 'atomic:b'].map(s => consent.ask(s)),
    );

    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    answers[0](true);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    answers[1](false);
    expect(await all).toEqual([true, true, false, false]);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('stops asking a person who keeps refusing', async () => {
    const ask = vi.fn(async () => false);
    const consent = readConsent(() => [], ask);

    for (const root of ['a', 'b', 'c', 'd', 'e'])
      expect(await consent.ask(root)).toBe(false);
    expect(ask).toHaveBeenCalledTimes(3);
  });
});
