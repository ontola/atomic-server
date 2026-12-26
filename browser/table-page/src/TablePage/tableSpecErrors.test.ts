// @wc-ignore-file
import { describe, expect, it, vi } from 'vitest';
import {
  core,
  dataBrowser,
  type JSONValue,
  type Resource,
  type Store,
} from '@tomic/react';
import { buildTableFromSpec, type TableSpec } from './createTableFromSpec.js';
import { addTableColumns, defaultViewName, resolveView } from './tableOps.js';

const { tableViews, tableDefaultView, viewKind } = dataBrowser.properties;

describe('a table spec with a mistake in it', () => {
  const spec: TableSpec = {
    name: 'Partijen',
    rowName: 'Partij',
    columns: [
      { name: 'Partij', type: 'text' },
      { name: 'Zetten', type: 'number' },
      { name: 'Uitslag', type: 'select', options: ['Gewonnen', 'Verloren'] },
    ],
  };

  /** Fails, and says so before the store was asked for anything. */
  const failure = async (wrong: Partial<TableSpec>): Promise<string> => {
    const touched = vi.fn();
    const store = new Proxy({} as Store, {
      get: (_, name) => {
        touched(name);

        return () => {
          throw new Error(`asked the store to ${String(name)}`);
        };
      },
    });
    const error: Error = await buildTableFromSpec(
      store,
      { ...spec, ...wrong },
      { parent: 'app', driveSubject: 'drive', addToOntology: touched },
    ).then(
      () => new Error('it was made'),
      e => e,
    );
    expect(touched).not.toHaveBeenCalled();

    return error.message;
  };

  it('says what the title column is called when that was translated', async () => {
    const view = { name: 'Alles', kind: 'table', columns: ['Naam', 'Partij'] };

    expect(await failure({ views: [view as never] })).toBe(
      'Unknown column "Naam" for the column list. The title column is always called "name", in every language. The other columns: Partij, Zetten, Uitslag',
    );
    expect(await failure({ rows: [{ Naam: 'Oma' }] })).toContain(
      'Unknown column "Naam" for a row. The title column is always called "name"',
    );
  });

  it('makes nothing for a wrong option or a wrong value', async () => {
    expect(await failure({ rows: [{ Uitslag: 'Remise' }] })).toBe(
      'Column "Uitslag" has no option "Remise". Its options: Gewonnen, Verloren',
    );
    expect(await failure({ rows: [{ Zetten: 'veel' }] })).toContain(
      'Column "Zetten" (number) can\'t hold "veel"',
    );
  });

  it.each([
    ['takes the table away when a view fails', undefined, true],
    ['keeps a table that was handed over', vi.fn(async () => {}), false],
  ])('%s', async (_, onTable, gone) => {
    const destroyed: string[] = [];
    const store = {
      getResource: async () => ({ props: {}, get: () => undefined }),
      newResource: async ({ isA }: { isA: string }) => {
        if (isA === dataBrowser.classes.view) throw new Error('offline');

        return {
          subject: isA,
          get: () => undefined,
          save: async () => {},
          destroy: async () => void destroyed.push(isA),
        };
      },
    } as unknown as Store;

    await expect(
      buildTableFromSpec(
        store,
        {
          name: 'Taken',
          columns: [],
          views: [{ name: 'Alles', kind: 'table' }],
        },
        { parent: 'app', driveSubject: 'd', addToOntology: vi.fn(), onTable },
      ),
    ).rejects.toThrow('offline');
    expect(destroyed.includes(dataBrowser.classes.table)).toBe(gone);
    if (onTable) expect(onTable).toHaveBeenCalledOnce();
    if (onTable) expect(destroyed).toEqual([]);
  });

  it('says which columns can hold several values', async () => {
    const columns = [{ name: 'Gasten', type: 'text', multiple: true }] as const;
    const message =
      'Column "Gasten" (text) can\'t hold several values. Only a select or a relation column can: use one of those, or a table of its own';

    expect(await failure({ columns: [...columns] })).toContain(message);
    await expect(
      addTableColumns({} as Store, {
        table: {} as Resource,
        tableClass: {} as Resource,
        columns: [...columns],
      }),
    ).rejects.toThrow(message);
  });

  it('finds no mistake in one without', async () => {
    const touched = await buildTableFromSpec(
      {
        getResource: async () => {
          throw new Error('started');
        },
      } as unknown as Store,
      {
        ...spec,
        rows: [{ name: 'Oma', Partij: 'e4', Zetten: 12, Uitslag: 'Verloren' }],
        views: [
          { name: 'Alles', kind: 'table', columns: ['name', 'Uitslag'] },
        ] as never,
      },
      { parent: 'app', driveSubject: 'drive', addToOntology: vi.fn() },
    ).catch(e => (e as Error).message);

    expect(touched).toBe('started');
  });
});

describe('the view of a table nobody opened', () => {
  function newTable() {
    const resources = new Map<string, Resource>();

    const make = (subject: string, values: Record<string, JSONValue>) => {
      const resource = {
        subject,
        get title() {
          return String(values[core.properties.name]);
        },
        get: (property: string) => values[property],
        set: async (property: string, value: JSONValue) => {
          values[property] = value;
        },
        push: (property: string, added: string[]) => {
          values[property] = [
            ...((values[property] as string[]) ?? []),
            ...added,
          ];
        },
        save: async () => undefined,
      } as unknown as Resource;
      resources.set(subject, resource);

      return resource;
    };

    const newResource = vi.fn(
      async ({ propVals }: { propVals: Record<string, JSONValue> }) =>
        make(`view-${newResource.mock.calls.length}`, { ...propVals }),
    );
    const store = {
      newResource,
      getResource: async (subject: string) => resources.get(subject)!,
    } as unknown as Store;

    return { store, newResource, table: make('table', {}) };
  }

  it('is the one it would open with, saved once', async () => {
    const { store, table, newResource } = newTable();
    // Two calls of one answer run at the same time.
    const [view, same] = await Promise.all([
      resolveView(store, table),
      resolveView(store, table, 'default view'),
    ]);

    expect(same).toBe(view);
    expect(view.get(core.properties.name)).toBe(defaultViewName());
    expect(view.get(viewKind)).toBe('table');
    expect(table.get(tableViews)).toEqual([view.subject]);
    expect(table.get(tableDefaultView)).toBe(view.subject);
    expect(await resolveView(store, table)).toBe(view);
    expect(newResource).toHaveBeenCalledOnce();
  });

  it('is not made for the name of another view', async () => {
    const { store, table, newResource } = newTable();

    await expect(resolveView(store, table, 'Bord')).rejects.toThrow(
      'Unknown view "Bord". This table only has its "Default View"',
    );
    expect(newResource).not.toHaveBeenCalled();
  });
});
