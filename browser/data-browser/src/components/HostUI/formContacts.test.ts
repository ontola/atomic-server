// @vitest-environment jsdom
// @wc-ignore-file
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BLOB,
  CHUNKS,
  core,
  dataBrowser,
  Datatype,
  Resource,
  server,
  Store,
  type JSONValue,
  bytesToHex,
  hexToBytes,
} from '@tomic/react';
import { AppReads, readConsent } from '@chunks/AppPage/appReads';
import { formPlace } from './formPlace';

const { isA, parent, write, name, shortname, datatype, classtype } =
  core.properties;
const { allowsOnly, requires, recommends, constraints } = core.properties;
const ME = 'atomic:agent:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const DRIVE = 'atomic:drive';
const APP = 'atomic:app';
const TABLE = 'atomic:table';
const CLASS = 'atomic:class';
const ROW = 'atomic:row';
const MINE = 'atomic:mine';
const LINK = 'atomic:link';
const LINKS = 'atomic:links';
const NOTE = 'atomic:note';
const TEXT = 'atomic:text';
const FILE = 'atomic:file';
const OWN = 'http://localhost:9883';
const OTHER = 'https://api.example.com';
const OTHER_2 = 'https://two.example.com';
const HASH = 'a'.repeat(64);

let store: Store;
let unhosted: boolean;
let asked: string[];

function add(subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as never);
  resource.loading = false;
  store.addResource(resource, { skipCommitCompare: true });
}

const column = (subject: string, type: string, more: object = {}) =>
  add(subject, {
    [parent]: APP,
    [isA]: [core.classes.property],
    [shortname]: subject.split(':')[1],
    [core.properties.description]: 'A column',
    [datatype]: type,
    ...more,
  });

const rowClass = (more: object = {}) =>
  add(CLASS, {
    [parent]: APP,
    [isA]: [core.classes.class],
    [requires]: [LINK],
    [recommends]: [LINKS, NOTE, TEXT, FILE],
    ...more,
  });

const form = (
  ask: { subject: string } | { propVals: Record<string, JSONValue> },
  allow: string[] = [],
) => {
  const contacts: string[] = [];

  return formPlace(
    store,
    'subject' in ask
      ? { ...ask, propVals: {} }
      : { classSubject: CLASS, parent: TABLE, propVals: ask.propVals as never },
    {
      writeRoot: APP,
      mayWriteUnder: async () => true,
      requireRead: async () => undefined,
      contacts: new AppReads(
        store,
        { app: APP, drive: DRIVE },
        async () => undefined,
        readConsent(
          () => [],
          async () => false,
          {
            granted: () => contacts,
            ask: async origin => {
              asked.push(origin);
              if (allow.includes(origin)) contacts.push(origin);

              return allow.includes(origin);
            },
          },
        ),
      ),
    },
  );
};

/** What was looked up on another server. */
const lookedUp = () =>
  vi
    .mocked(store.getResource)
    .mock.calls.map(([subject]) => subject)
    .filter(subject => /^https?:/.test(subject));

const refused = async (ask: Parameters<typeof form>[0]) => {
  await expect(form(ask)).rejects.toMatchObject({ code: 'forbidden' });
  expect(asked).toEqual([OTHER]);
  expect(lookedUp()).toEqual([]);
};

beforeEach(() => {
  unhosted = false;
  asked = [];
  store = new Store({ serverUrl: OWN });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: ME } as never);
  vi.spyOn(store, 'isUnhostedDrive').mockImplementation(() => unhosted);
  const local = store.getLocalResource.bind(store);
  vi.spyOn(store, 'getResource').mockImplementation(async subject =>
    local(subject),
  );
  add(DRIVE, { [isA]: [server.classes.drive], [write]: [ME] });
  add(APP, { [parent]: DRIVE });
  add(TABLE, {
    [parent]: APP,
    [isA]: [dataBrowser.classes.table],
    [classtype]: CLASS,
  });
  add(MINE, { [parent]: APP, [name]: 'Mine' });
  rowClass();
  column(LINK, Datatype.ATOMIC_URL);
  column(LINKS, Datatype.RESOURCEARRAY);
  column(NOTE, Datatype.MARKDOWN);
  column(TEXT, Datatype.STRING);
  column(FILE, Datatype.ATOMIC_URL, { [classtype]: server.classes.file });
});

describe.each([false, true])('a form of an app, unhosted: %s', without => {
  beforeEach(() => {
    unhosted = without;
  });

  it.each<[string, Record<string, JSONValue>]>([
    ['a relation', { [LINK]: `${OTHER}/a` }],
    ['a file', { [FILE]: `${OTHER}/a` }],
    ['a list', { [LINKS]: [MINE, `${OTHER}/a`] }],
    ['a property', { [`${OTHER}/a`]: 'x' }],
    ['an image', { [NOTE]: `Look: ![a](${OTHER}/a.png)` }],
    ['a reference image', { [NOTE]: `![a][b]\n\n[b]: ${OTHER}/a.png` }],
    ['an image in a link', { [NOTE]: `[![a](${OTHER}/a.png)](/b)` }],
    ['an image in a table', { [NOTE]: `|a|\n|-|\n|![a](${OTHER}/a.png)|` }],
    ['an image in a task', { [NOTE]: `- [ ] ![a](${OTHER}/a.png)` }],
    ['an HTML image', { [NOTE]: `a\n\n<IMG alt="" src='${OTHER}/a.png'>` }],
    ['an HTML block', { [NOTE]: `<div>\n<img src="${OTHER}/a.png">\n</div>` }],
    [
      'an image with entities',
      { [NOTE]: '<img src="https&#58;//api&period;example.com/a.png">' },
    ],
    ['an image of a known term', { [NOTE]: `![a](${OTHER}/stored)` }],
  ])('asks before %s is looked up', async (_, propVals) => {
    // The browser loads an image also when a resource of that name is here.
    if (JSON.stringify(propVals).includes('/stored'))
      add(`${OTHER}/stored`, { [parent]: APP });
    await refused({ propVals });
  });

  it('asks before it looks up what is stored in a row', async () => {
    add(ROW, { [parent]: TABLE, [isA]: [CLASS], [LINK]: `${OTHER}/a` });
    await refused({ subject: ROW });
  });

  it.each<[string, () => void]>([
    ['column', () => rowClass({ [requires]: [`${OTHER}/a`] })],
    [
      'class of a column',
      () => column(LINK, Datatype.ATOMIC_URL, { [classtype]: `${OTHER}/a` }),
    ],
    [
      'option',
      () =>
        column(LINKS, Datatype.RESOURCEARRAY, { [allowsOnly]: [`${OTHER}/a`] }),
    ],
    [
      'class in the constraints',
      () => rowClass({ [constraints]: { [LINK]: { class: `${OTHER}/a` } } }),
    ],
    [
      'option in the constraints',
      () => rowClass({ [constraints]: { [LINKS]: { enum: [`${OTHER}/a`] } } }),
    ],
  ])('asks before the %s is looked up', async (_, change) => {
    change();
    await refused({ propVals: {} });
  });

  it('asks for the class of a row before it looks at it', async () => {
    add(ROW, { [parent]: MINE, [isA]: [`${OTHER}/a`] });
    await expect(form({ subject: ROW })).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(asked).toEqual([OTHER]);
    expect(lookedUp()).toEqual([]);
  });

  it('asks for what a relation is in, as its rights are looked up there', async () => {
    add(MINE, { [parent]: `${OTHER}/folder` });
    await refused({ propVals: { [LINK]: MINE } });
  });

  it('asks before the preview of a file, unless its bytes are here', async () => {
    const getBlob = vi.fn(async (): Promise<Uint8Array | null> => null);
    vi.spyOn(store, 'getClientDb').mockReturnValue({ getBlob } as never);
    add(MINE, {
      [parent]: APP,
      [isA]: [server.classes.file],
      [server.properties.downloadUrl]: `${OTHER}/download/files/${HASH}`,
      [BLOB]: `atomic:blob:${HASH}`,
    });
    const image = `![a](${OTHER}/download/files/${HASH})`;
    await refused({ propVals: { [FILE]: MINE } });
    asked = [];
    await refused({ propVals: { [NOTE]: image } });

    asked = [];
    getBlob.mockResolvedValue(new Uint8Array([1]));
    await form({ propVals: { [FILE]: MINE, [NOTE]: image } });
    expect(asked).toEqual([]);
  });

  it('does not ask for a file that is on this device in chunks', async () => {
    const part = 'b'.repeat(64);
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      getBlob: async (hash: Uint8Array) =>
        bytesToHex(hash) === part ? new Uint8Array([1]) : null,
      blake3Hash: async () => hexToBytes(HASH),
    } as never);
    add(MINE, {
      [parent]: APP,
      [isA]: [server.classes.file],
      [server.properties.downloadUrl]: `${OTHER}/download/files/${HASH}`,
      [BLOB]: `atomic:blob:${HASH}`,
      [CHUNKS]: [`atomic:blob:${part}`],
    });
    await form({ propVals: { [FILE]: MINE } });
    expect(asked).toEqual([]);
  });

  it('asks for the address in a query of the server of this page', async () => {
    expect(window.location.origin).not.toBe(OWN);
    const image = (address: string) => ({
      propVals: { [NOTE]: `![a](/search?q=${encodeURIComponent(address)})` },
    });
    await refused(image(`${OTHER}/a`));

    asked = [];
    await form(image(`${window.location.origin}/a`));
    await form(image(`${OWN}/a`));
    expect(asked).toEqual([]);
  });

  it('takes an address without a scheme for what it is', async () => {
    await expect(
      form({ propVals: { [NOTE]: '![a](//api.example.com/a.png)' } }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(asked).toEqual([`${window.location.protocol}//api.example.com`]);
  });

  it('finds a column however its id is written', async () => {
    await refused({ propVals: { 'did:ad:link': `${OTHER}/a` } });
  });

  it('opens when all of them are allowed', async () => {
    const propVals = {
      [LINK]: `${OTHER}/a`,
      [NOTE]: `![a](${OTHER_2}/a.png)`,
    };
    await expect(form({ propVals }, [OTHER, OTHER_2])).resolves.toMatchObject({
      values: propVals,
    });
    expect(asked).toEqual([OTHER, OTHER_2]);
    expect(lookedUp()).toContain(`${OTHER}/a`);
  });

  it('does not ask for what contacts no other server', async () => {
    await form({
      propVals: {
        [TEXT]: `${OTHER}/a ![a](${OTHER}/a.png)`,
        [LINK]: MINE,
        [LINKS]: [`${OWN}/a`, 'did:ad:gone', name],
        [NOTE]: [
          `[a](${OTHER}/a) <${OTHER}/a> <b>b</b>`,
          `\`![a](${OTHER}/a.png)\` \\![a](${OTHER}/a.png)`,
          `![a](${OWN}/a.png) ![a](/a.png) ![a](data:image/png;base64,AA)`,
        ].join('\n\n'),
      },
    });
    expect(asked).toEqual([]);
  });
});
