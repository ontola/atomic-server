// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';
import {
  Agent,
  collections,
  CollectionBuilder,
  contacts,
  core,
  dataBrowser,
  Resource,
  Store,
  type QueryFilter,
} from '@tomic/react';
import { getOrCreateContactsTable, moveLooseContacts } from './contactsTable';
import {
  pendingInviteQuery,
  savePendingInviteLink,
  savePendingInvites,
} from './pendingInvites';

// The browser build loads its WASM over HTTP.
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const HOME = 'https://node.example';
const DRIVE = 'atomic:private';
const TARGET = 'atomic:project';
const { parent, isA, name, classtype } = core.properties;
const { email, invitedTo, contactsTable } = contacts.properties;
const { contact: Contact } = contacts.classes;
const { table: Table, folder: Folder } = dataBrowser.classes;

let store: Store;
let save: ReturnType<typeof vi.spyOn>;
let queries: URL[];

const add = (subject: string, values: Record<string, unknown>): Resource => {
  const resource = new Resource(subject);
  resource.setStore(store);
  resource.applyHydratedValues(
    Object.entries(values) as Parameters<Resource['applyHydratedValues']>[0],
  );
  store.addResource(resource);

  return resource;
};

const addContact = (id: string, under: string, address = `${id}@example.com`) =>
  add(`atomic:${id}`, {
    [isA]: [Contact],
    [parent]: under,
    [name]: address || 'Invite link',
    [email]: address,
    [invitedTo]: TARGET,
  });

const get = (subject: string) => store.resources.get(subject)!;
const parentOf = (subject: string) => get(subject).get(parent);
const childrenOf = (subject: string) =>
  [...store.resources.values()].filter(r => r.get(parent) === subject);

/** Answers `/query` from what the store holds, a page at a time. */
const answer = (url: URL) => {
  const filters = [
    {
      property: url.searchParams.get('property'),
      value: url.searchParams.get('value'),
    },
    ...JSON.parse(url.searchParams.get('filters') ?? '[]'),
  ] as { property: string; value: string }[];
  const found = [...store.resources.values()]
    .filter(r =>
      filters.every(f => [r.get(f.property)].flat().includes(f.value)),
    )
    .map(r => r.subject);
  const size = Number(url.searchParams.get('page_size'));
  const from = Number(url.searchParams.get('current_page') ?? 0) * size;

  return {
    '@id': url.href,
    [collections.properties.members]: found.slice(from, from + size),
    [collections.properties.totalMembers]: found.length,
  };
};

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  store = new Store({ serverUrl: HOME, connect: false });
  store.setAgent(await Agent.generateNonExtractable());
  store.setServerConnected(true);
  queries = [];
  store.injectFetch(async input => {
    const url = new URL(String(input));
    if (url.pathname !== '/query') return new Response('', { status: 404 });
    queries.push(url);

    return new Response(JSON.stringify(answer(url)));
  });
  save = vi
    .spyOn(Resource.prototype, 'save')
    .mockResolvedValue('persisted' as never);
  add(DRIVE, { [name]: 'Personal' });
});

const makeTable = () => getOrCreateContactsTable(store, DRIVE);
const invite = (...emails: string[]) =>
  savePendingInvites(store, DRIVE, TARGET, emails, 'write');
/** Lets the move that an invite starts in the background finish. */
const settle = () => new Promise(r => setTimeout(r, 50));

it('makes one table of Contacts and finds it again', async () => {
  const table = await makeTable();

  expect(await makeTable()).toBe(table);
  expect(get(DRIVE).get(contactsTable)).toBe(table);
  expect(get(table).hasClasses(Table)).toBe(true);
  expect(get(table).get(classtype)).toBe(Contact);
  expect(parentOf(table)).toBe(DRIVE);
});

it('files an email invite in the table and moves older ones there', async () => {
  addContact('old', DRIVE);
  const [subject] = await invite('marit@example.com');
  await settle();
  const table = get(DRIVE).get(contactsTable);

  expect(parentOf(subject)).toBe(table);
  expect(parentOf('atomic:old')).toBe(table);
});

it('keeps a copied link out of the table', async () => {
  await savePendingInviteLink(store, DRIVE, TARGET, 'read');

  expect(get(DRIVE).get(contactsTable)).toBeUndefined();
  expect(childrenOf(DRIVE).map(r => r.get(email))).toEqual(['']);
});

it('still records the invite when there can be no table', async () => {
  const drive = get(DRIVE);
  vi.spyOn(drive, 'set').mockRejectedValue(new Error('read only'));
  const [subject] = await invite('marit@example.com');

  expect(parentOf(subject)).toBe(DRIVE);
});

it('moves every loose contact, once, and nothing else', async () => {
  const table = await makeTable();
  const trash = 'atomic:trash';
  add(trash, { [isA]: [Folder], [parent]: DRIVE, [name]: 'Trash' });
  add('atomic:mine', { [isA]: [Folder], [parent]: DRIVE, [name]: 'Clients' });
  addContact('trashed', trash);
  addContact('filed', 'atomic:mine');
  addContact('link', DRIVE, '');
  add('atomic:doc', { [isA]: [Folder], [parent]: DRIVE });
  for (let i = 0; i < 130; i++) addContact(`c${i}`, DRIVE);
  save.mockClear();

  await moveLooseContacts(store, DRIVE, table);

  expect(childrenOf(table)).toHaveLength(130);
  expect(save).toHaveBeenCalledTimes(130);
  expect(queries.some(q => q.searchParams.get('current_page') === '1')).toBe(
    true,
  );
  expect(parentOf('atomic:trashed')).toBe(trash);
  expect(parentOf('atomic:filed')).toBe('atomic:mine');
  expect(parentOf('atomic:link')).toBe(DRIVE);
  expect(parentOf('atomic:doc')).toBe(DRIVE);

  save.mockClear();
  await moveLooseContacts(store, DRIVE, table);
  expect(save).not.toHaveBeenCalled();
});

it('adopts the rows of a second Contacts table only', async () => {
  const table = await makeTable();
  add('atomic:copy', {
    [isA]: [Table],
    [parent]: DRIVE,
    [name]: 'Contacts',
    [classtype]: Contact,
  });
  add('atomic:leads', {
    [isA]: [Table],
    [parent]: DRIVE,
    [name]: 'Leads',
    [classtype]: Contact,
  });
  addContact('row', 'atomic:copy');
  addContact('lead', 'atomic:leads');

  await moveLooseContacts(store, DRIVE, table);

  expect(parentOf('atomic:row')).toBe(table);
  expect(parentOf('atomic:lead')).toBe('atomic:leads');
});

it('moves the others when one contact fails, and says so', async () => {
  const table = await makeTable();
  addContact('a', DRIVE);
  const broken = addContact('b', DRIVE);
  addContact('c', DRIVE);
  vi.spyOn(broken, 'set').mockRejectedValue(new Error('no rights'));

  await expect(moveLooseContacts(store, DRIVE, table)).rejects.toThrow(
    'no rights',
  );
  expect(parentOf('atomic:a')).toBe(table);
  expect(parentOf('atomic:b')).toBe(DRIVE);
  expect(parentOf('atomic:c')).toBe(table);
});

it('leaves a table in the Trash alone and makes a new one', async () => {
  const old = await makeTable();
  addContact('row', old);
  const trash = 'atomic:trash';
  add(trash, { [isA]: [Folder], [parent]: DRIVE });
  await get(DRIVE).set(dataBrowser.properties.trashFolder, trash, false);
  await get(old).set(parent, trash, false);

  const [subject] = await invite('marit@example.com');
  await settle();
  const table = get(DRIVE).get(contactsTable);

  expect(table).not.toBe(old);
  expect(parentOf(subject)).toBe(table);
  expect(parentOf('atomic:row')).toBe(old);
});

it('still finds a pending invite after it moved', async () => {
  addContact('old', DRIVE);
  addContact('link', DRIVE, '');

  const pending = async () => {
    const query = pendingInviteQuery(DRIVE, TARGET) as Required<QueryFilter>;

    return new CollectionBuilder(store)
      .setDrive(query.drive)
      .setProperty(query.property)
      .setValue(query.value)
      .setFilters(query.filters)
      .setPageSize(100)
      .build()
      .getAllMembers();
  };

  const before = await pending();
  await moveLooseContacts(store, DRIVE, await makeTable());

  expect(parentOf('atomic:old')).not.toBe(DRIVE);
  expect(before).toHaveLength(2);
  expect(await pending()).toEqual(before);
});
