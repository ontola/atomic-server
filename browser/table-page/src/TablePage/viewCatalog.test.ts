// @wc-ignore-file
import { Datatype, dataBrowser } from '@tomic/react';
import { describe, expect, it, vi } from 'vitest';
const schemaSetup = vi.hoisted(() => ({
  createPropertyOnClass: vi.fn(),
  createSelectPropertyOnClass: vi.fn(),
}));
vi.mock('./Kanban/createSelectProperty.js', () => schemaSetup);
import {
  loadViewCatalog,
  externalViews,
  validViewBindings,
  offeredViewKinds,
  parseViewRendererReference,
  parseViewCatalog,
  resolveView,
  setupViewBindings,
  setupRequiredKinds,
  viewBindingPropVals,
} from './viewCatalog.js';

const manifest = {
  id: 'issues',
  name: 'Issues',
  type: 'collection-view',
  bindings: {
    status: {
      match: [
        {
          datatype: 'resource-array',
          classType: 'https://atomicdata.dev/classes/Tag',
        },
      ],
      explicitMatch: [{ datatype: 'boolean' }],
      createIfMissing: {
        name: 'Status',
        datatype: 'resource-array',
        classType: 'https://atomicdata.dev/classes/Tag',
      },
    },
  },
};
const checkbox = {
  subject: 'checkbox',
  datatype: Datatype.BOOLEAN,
  shortname: 'vaccinated',
  classType: undefined,
};
const status = {
  subject: 'status',
  datatype: Datatype.RESOURCEARRAY,
  shortname: 'status',
  classType: dataBrowser.classes.tag,
};
const catalog = parseViewCatalog({ version: 1, entries: [manifest] });

describe('collection view discovery', () => {
  it('does not automatically bind an unrelated checkbox', () => {
    expect(resolveView(catalog[0], [checkbox]).status).toBe('setup');
  });
  it('accepts explicitly configured checkbox and matching tag arrays', () => {
    expect(
      resolveView(catalog[0], [checkbox], { status: 'checkbox' }).bindings
        .status,
    ).toBe('checkbox');
    expect(resolveView(catalog[0], [status]).bindings.status).toBe('status');
  });
  it('uses a valid saved property binding before automatic matching', () => {
    const savedStatus = {
      ...status,
      subject: 'saved-status',
      shortname: 'old_status',
    };
    expect(
      resolveView(catalog[0], [status, savedStatus], { status: 'saved-status' })
        .bindings.status,
    ).toBe('saved-status');
  });
  it('uses only structurally valid saved bindings and reports missing schema roles', () => {
    const resolution = resolveView(catalog[0], [checkbox]);

    expect(resolution.bindings).toEqual({});
    expect(resolution.missing).toEqual({
      status: manifest.bindings.status.createIfMissing,
    });
  });
  it('creates missing select schema only when explicitly selected', async () => {
    const store = {} as never;
    const rowClass = {} as never;
    schemaSetup.createSelectPropertyOnClass.mockResolvedValueOnce({
      subject: 'created-status',
    });

    const resolution = resolveView(catalog[0], [checkbox]);
    const bindings = await setupViewBindings(
      store,
      rowClass,
      catalog[0],
      resolution,
    );

    expect(schemaSetup.createSelectPropertyOnClass).toHaveBeenCalledWith(
      store,
      rowClass,
      { name: 'Status', tags: [], max: 1 },
    );
    expect(bindings).toEqual({ status: 'created-status' });
  });
  it('sets only the declared default on a newly created Kanban property', async () => {
    const kanban = parseViewCatalog({
      version: 1,
      entries: [
        {
          id: 'kanban',
          name: 'Kanban',
          type: 'collection-view',
          bindings: {
            groupBy: {
              match: [
                {
                  datatype: 'resource-array',
                  classType: 'https://atomicdata.dev/classes/Tag',
                },
              ],
              createIfMissing: {
                name: 'Status',
                datatype: 'resource-array',
                classType: 'https://atomicdata.dev/classes/Tag',
                options: ['Todo', 'Doing', 'Done'],
                defaultOption: 'Todo',
              },
            },
          },
        },
      ],
    })[0];
    const store = {} as never;
    const rowClass = {} as never;
    const table = {
      get: vi.fn(() => undefined),
      set: vi.fn(async () => undefined),
      save: vi.fn(async () => 'persisted'),
    } as never;
    schemaSetup.createSelectPropertyOnClass.mockResolvedValueOnce({
      subject: 'created-status',
      tags: { Todo: 'todo-tag', Doing: 'doing-tag', Done: 'done-tag' },
    });

    await setupViewBindings(
      store,
      rowClass,
      kanban,
      resolveView(kanban, []),
      table,
    );

    expect(table.set).toHaveBeenCalledWith(
      dataBrowser.properties.tableRowDefaults,
      { 'created-status': ['todo-tag'] },
    );
    expect(table.save).toHaveBeenCalledOnce();
  });
  it('requires distinct properties for two roles and supports empty tables', () => {
    const timer = parseViewCatalog({
      version: 1,
      entries: [
        {
          id: 'timer',
          name: 'Timer',
          type: 'collection-view',
          bindings: {
            start: {
              match: [{ datatype: 'timestamp' }],
              createIfMissing: { name: 'Start', datatype: 'timestamp' },
            },
            end: {
              match: [{ datatype: 'timestamp' }],
              createIfMissing: { name: 'End', datatype: 'timestamp' },
            },
          },
        },
      ],
    })[0];
    const onlyOne = {
      subject: 'one',
      datatype: Datatype.TIMESTAMP,
      shortname: 'start_at',
    };
    expect(resolveView(timer, [onlyOne]).status).toBe('setup');
    const dashboard = parseViewCatalog({
      version: 1,
      entries: [
        {
          id: 'dashboard',
          name: 'Dashboard',
          type: 'collection-view',
          bindings: {},
          setup: { resource: 'https://atomicdata.dev/classes/Dashboard' },
        },
      ],
    })[0];
    expect(resolveView(dashboard, []).status).toBe('setup');
  });
  it('creates only missing bindings after selection and persists resolved subjects', async () => {
    const timer = parseViewCatalog({
      version: 1,
      entries: [
        {
          id: 'timer',
          name: 'Timer',
          type: 'collection-view',
          bindings: {
            start: {
              match: [{ datatype: 'timestamp', shortnamePrefixes: ['start'] }],
              createIfMissing: { name: 'Start', datatype: 'timestamp' },
            },
            end: {
              match: [{ datatype: 'timestamp', shortnamePrefixes: ['end'] }],
              createIfMissing: { name: 'End', datatype: 'timestamp' },
            },
          },
        },
      ],
    })[0];
    const start = {
      subject: 'start-property',
      datatype: Datatype.TIMESTAMP,
      shortname: 'start_at',
    };
    const resolution = resolveView(timer, [start]);
    const store = {} as never;
    const rowClass = {} as never;
    schemaSetup.createPropertyOnClass.mockResolvedValueOnce('end-property');

    const bindings = await setupViewBindings(
      store,
      rowClass,
      timer,
      resolution,
    );

    expect(schemaSetup.createPropertyOnClass).toHaveBeenCalledTimes(1);
    expect(schemaSetup.createPropertyOnClass).toHaveBeenCalledWith(
      store,
      rowClass,
      { name: 'End', datatype: Datatype.TIMESTAMP },
    );
    expect(bindings).toEqual({ start: 'start-property', end: 'end-property' });
    expect(viewBindingPropVals(bindings)).toEqual({
      [dataBrowser.properties.viewGroupBy]: 'start-property',
      [dataBrowser.properties.viewEndProp]: 'end-property',
    });
  });
  it('keeps table native and ignores unknown native renderer IDs', () => {
    const parsed = parseViewCatalog({
      version: 1,
      entries: [manifest, { ...manifest, id: 'https://example.com/app' }],
    });
    expect(offeredViewKinds(parsed, [status])).toEqual(['table', 'issues']);
    expect(offeredViewKinds(undefined, [])).toContain('table');
  });
  it('rejects malformed matching rules', () => {
    expect(() =>
      parseViewCatalog({
        version: 1,
        entries: [
          {
            ...manifest,
            bindings: { status: { match: [{ datatype: 'unknown' }] } },
          },
        ],
      }),
    ).toThrow();
  });
  it('rejects invalid setup and creation declarations', () => {
    expect(() =>
      parseViewCatalog({
        version: 1,
        entries: [
          {
            ...manifest,
            setup: { resource: 'Dashboard' },
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      parseViewCatalog({
        version: 1,
        entries: [
          {
            ...manifest,
            bindings: {
              status: {
                match: [{ datatype: 'boolean' }],
                createIfMissing: 'run code',
              },
            },
          },
        ],
      }),
    ).toThrow();
  });
  it('labels compatible and setup-required kinds separately', () => {
    const views = parseViewCatalog({
      version: 1,
      entries: [
        {
          ...manifest,
          bindings: {
            status: {
              ...manifest.bindings.status,
              createIfMissing: {
                name: 'Status',
                datatype: 'resource-array',
                classType: 'https://atomicdata.dev/classes/Tag',
              },
            },
          },
        },
      ],
    });
    expect(offeredViewKinds(views, [status])).toEqual(['table', 'issues']);
    expect(setupRequiredKinds(views, [checkbox])).toEqual(new Set(['issues']));
  });
  it('caches a catalog request for the page lifetime', async () => {
    const response = {
      ok: true,
      json: async () => ({ version: 1, entries: [manifest] }),
    };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(response as Response);
    const first = await loadViewCatalog('/views/catalog.json');
    const second = await loadViewCatalog('/views/catalog.json');
    expect(first).toBe(second);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockRestore();
  });
  it('parses saved renderer pins and rejects malformed digests', () => {
    const renderer = {
      id: 'issues',
      version: '1.2.3',
      url: 'https://plugins.example/views/issues.js',
      sha256: 'a'.repeat(64),
    };

    expect(parseViewRendererReference(renderer)).toEqual(renderer);
    expect(
      parseViewRendererReference({ ...renderer, sha256: 'bad-digest' }),
    ).toBeUndefined();
  });
  it('retains release metadata for host-side saved-version resolution', () => {
    const release = { version: '1.1.0', bundle: { url: 'old.js' } };
    const entries = parseViewCatalog({
      version: 1,
      entries: [{ ...manifest, releases: [release] }],
    });

    expect(entries[0].releases).toEqual([release]);
  });
});

describe('external collection views', () => {
  const url = 'https://catalog.example/views/catalog.json';
  const date = { ...checkbox, datatype: Datatype.DATE, subject: 'due' };
  const time = { ...date, datatype: Datatype.TIMESTAMP, subject: 'created' };
  const range = {
    type: 'collection-view',
    name: 'Range',
    id: 'range-plot',
    readOnly: true,
    bindings: {
      start: { match: [{ datatype: 'date' }, { datatype: 'timestamp' }] },
      end: { match: [{ datatype: 'date' }] },
    },
    bundle: { version: '1.2.3', url: './range.js', sha256: 'f'.repeat(64) },
  };
  const parse = (...entries: unknown[]) =>
    parseViewCatalog({ version: 1, entries });

  it('finds distinct matching columns without affecting native setup or requiring a known id', () => {
    const views = parse(range);
    const [external] = externalViews(views, url);

    expect(external.id).toBe(range.id);
    expect(offeredViewKinds(views, [date, time])).toEqual(['table']);
    expect(resolveView(external, [date, time])).toMatchObject({
      status: 'compatible',
      bindings: { start: 'created', end: 'due' },
      missing: {},
    });
    expect(resolveView(external, [date])).toMatchObject({
      status: 'incompatible',
      missing: {},
    });
  });

  it('never remaps saved fields or adds roles as the row schema changes', () => {
    const [view] = parse(range);
    const fields = { start: 'created', end: 'due' };

    expect(validViewBindings(view, [date, time], fields)).toBe(true);
    expect(
      validViewBindings(view, [date, { ...time, subject: 'new' }], fields),
    ).toBe(false);
    expect(
      validViewBindings(view, [date, time], { ...fields, extra: 'private' }),
    ).toBe(false);
    expect(
      validViewBindings(view, [date, time], { start: 'due', end: 'due' }),
    ).toBe(false);
  });

  it('isolates unsupported entries, including attempts to use a native profile', () => {
    const broken = [
      { readOnly: undefined },
      { readOnly: false },
      { id: 'table' },
      { id: 'calendar' },
      { id: 'app/plot' },
      { setup: {} },
      { bindings: {} },
      { bindings: { constructor: range.bindings.end } },
      { bindings: { start: { ...range.bindings.start, createIfMissing: {} } } },
      { bindings: { start: { match: [{ datatype: 'unknown' }] } } },
      { bundle: { ...range.bundle, related: {} } },
      { releases: [{ ...range.bundle, layout: 'timer-grid' }] },
    ];

    expect(
      parse(...broken.map(value => ({ ...range, ...value })), manifest),
    ).toEqual(catalog);
    expect(
      externalViews(
        parse({
          ...range,
          bundle: { ...range.bundle, url: 'https://other.example/r.js' },
        }),
        url,
      ),
    ).toEqual([]);
  });

  it('requires a valid pin and explicit field subjects on a stored external view', () => {
    const pin = {
      id: range.id,
      ...range.bundle,
      url: new URL(range.bundle.url, url).href,
    };
    const renderer = { ...pin, bindings: { start: 'created', end: 'due' } };

    expect(parseViewRendererReference(JSON.stringify(renderer))).toEqual(
      renderer,
    );
    expect(
      parseViewRendererReference({ ...renderer, url: '' }),
    ).toBeUndefined();
    expect(parseViewRendererReference(pin)).toBeUndefined();
    expect(
      parseViewRendererReference({ ...pin, bindings: { date: 123 } }),
    ).toBeUndefined();
  });
});
