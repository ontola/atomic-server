import {
  Collection,
  commits,
  core,
  dataBrowser,
  Datatype,
  migratedEntryKey,
  type Resource,
  type Store,
} from '@tomic/lib';
import type { CollectionViewHost } from '@tomic/resource-ui/collectionView';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCollectionRelations } from './collectionRelations';

const drive = 'urn:drive';
const table = 'urn:table';
const row = 'urn:issue';
const agent = 'urn:reader';
const rowClass = 'urn:issue-type';
const driveProperty = 'https://atomicdata.dev/properties/drive';
const about = dataBrowser.properties.about;
const message = dataBrowser.classes.message;
const categoryLink = 'urn:category-field';
const declarations = {
  comments: {
    property: about,
    class: message,
    fields: [core.properties.description],
  },
  attachments: { property: categoryLink, class: 'urn:attachment', fields: [] },
  'invalid-link': {
    property: core.properties.description,
    class: message,
    fields: [],
  },
};
const active = () => true;

function fixture(lastSeen = 1) {
  const issueFields = {
    [core.properties.parent]: table,
    [core.properties.read]: [agent],
  };
  const messageFields = {
    [about]: row,
    [core.properties.description]: 'legacy',
    [commits.properties.createdAt]: 8,
    [core.properties.read]: [agent],
  };
  const key = migratedEntryKey(8, 'urn:migrated');

  const form = (
    subject: string,
    type: string,
    props: Record<string, unknown>,
    entries: unknown[] = [],
  ) => {
    const values: Record<string, unknown> = {
      [driveProperty]: drive,
      ...props,
    };

    return {
      subject,
      get: (property: string) => values[property],
      hasClasses: (candidate: string) => candidate === type,
      getPropVals: () => values,
      getCreatedAt: () => values[commits.properties.createdAt],
      listChatLogEntries: () => entries,
    } as unknown as Resource;
  };

  const all = [
    form(drive, 'urn:drive-type', {}),
    form(table, 'urn:table-type', {}),
    form(row, rowClass, issueFields),
    form('urn:filtered', rowClass, issueFields),
    form('urn:foreign', rowClass, {
      ...issueFields,
      [core.properties.parent]: 'urn:other-table',
    }),
    form('urn:legacy', message, messageFields),
    form('urn:migrated', message, messageFields),
    form('urn:wrong-issue', message, {
      ...messageFields,
      [about]: 'urn:filtered',
    }),
    form('urn:wrong-type', 'urn:bot', messageFields),
    form('urn:file', 'urn:attachment', {
      ...messageFields,
      [categoryLink]: [row],
    }),
    form('urn:wrong-drive', message, {
      ...messageFields,
      [driveProperty]: 'urn:other-drive',
    }),
    form('urn:private', message, {
      ...messageFields,
      [core.properties.read]: ['urn:other-agent'],
    }),
    form(
      'urn:page',
      dataBrowser.classes.chatLog,
      { [about]: row, [core.properties.read]: [agent] },
      [
        { key, entry: { t: 'migrated', c: 8, a: agent } },
        { key: '14-deadbeef', entry: { t: 'new', c: 20, a: agent } },
      ],
    ),
  ];
  const resources = new Map(all.map(resource => [resource.subject, resource]));
  const identity = { subject: agent };
  const store = {
    getAgent: () => identity,
    getServerUrl: () => 'http://localhost:1234',
    getProperty: async (id: string) => ({
      datatype: id === categoryLink ? Datatype.RESOURCEARRAY : Datatype.STRING,
    }),
    getResource: (id: string) => Promise.resolve(resources.get(id)),
    normalizeSubject: (id: string) => id,
    driveOfSubject: () => drive,
  } as unknown as Store;
  vi.spyOn(Collection.prototype, 'refresh').mockResolvedValue(undefined);
  vi.spyOn(Collection.prototype, 'getAllMembers').mockImplementation(
    async function (this: Collection) {
      // Deliberately include stale/unauthorized candidates as the local cache can.
      return all.slice(5).map(resource => resource.subject);
    },
  );
  const context = {
    table: resources.get(table),
    tableClass: { subject: rowClass },
    collection: { drive, getAllMembers: async () => [row, 'urn:foreign'] },
  } as unknown as CollectionViewHost;

  return {
    context,
    relations: createCollectionRelations(store, declarations, () => ({
      [row]: lastSeen,
    })),
    resources,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('manifest-declared collection relations', () => {
  it('projects declared fields, filters unreadable or unrelated resources, and merges migrated comments', async () => {
    const { context, relations, resources } = fixture();
    const request = (args: object) =>
      relations.read(
        context,
        {
          action: 'related',
          alias: 'comments',
          subject: row,
          limit: 1,
          ...args,
        },
        active,
      );
    expect(
      await relations.read(
        context,
        { action: 'relatedSummary', alias: 'comments', subjects: [row] },
        active,
      ),
    ).toEqual({ [row]: { count: 3, hasUnseen: true } });
    const page = await request({});
    expect(page).toEqual({
      items: [
        {
          subject: 'urn:page#14-deadbeef',
          createdAt: 20,
          props: { [core.properties.description]: 'new' },
        },
      ],
      nextCursor: 'urn:page#14-deadbeef',
    });
    expect(
      await request({ cursor: 'urn:page#14-deadbeef', limit: 2 }),
    ).toMatchObject({
      items: [
        {
          subject: 'urn:legacy',
          props: { [core.properties.description]: 'legacy' },
        },
        { props: { [core.properties.description]: 'migrated' } },
      ],
    });
    expect(relations.matches(resources.get('urn:page')!)).toBe(true);
    expect(relations.matches(resources.get('urn:wrong-issue')!)).toBe(false);
  });

  it('refuses undeclared relations, filtered or foreign rows, and overlarge result pages', async () => {
    const { context, relations } = fixture();
    const request = (args: object) =>
      relations.read(
        context,
        { action: 'related', alias: 'comments', subject: row, ...args },
        active,
      );
    await expect(request({ alias: 'constructor' })).rejects.toThrow(
      'relation is unavailable',
    );
    await expect(request({ subject: 'urn:filtered' })).rejects.toThrow(
      'outside the active collection',
    );
    await expect(request({ subject: 'urn:foreign' })).rejects.toThrow(
      'outside the active collection',
    );
    await expect(request({ limit: 51 })).rejects.toThrow(
      'Invalid related resources page',
    );
  });

  it('reads other schema-declared relations and rejects text properties', async () => {
    const { context, relations } = fixture();
    const request = (alias: string) =>
      relations.read(
        context,
        { action: 'relatedSummary', alias, subjects: [row] },
        active,
      );
    expect(await request('attachments')).toEqual({ [row]: { count: 1 } });
    await expect(request('invalid-link')).rejects.toThrow(
      'must link to resources',
    );
  });

  it('uses the same device-local read count as the native badge', async () => {
    const { context, relations } = fixture(3);
    expect(
      await relations.read(
        context,
        { action: 'relatedSummary', alias: 'comments', subjects: [row] },
        active,
      ),
    ).toEqual({ [row]: { count: 3, hasUnseen: false } });
  });
});
