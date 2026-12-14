// @vitest-environment jsdom
// @wc-ignore-file
import { renderHook, waitFor } from '@testing-library/react';
import {
  core,
  dataBrowser,
  Datatype,
  Resource,
  Store,
  StoreContext,
} from '@tomic/react';
import { useTableColumns } from '@tomic/table-page/TablePage/useTableColumns';
import {
  resolveView,
  type ViewManifest,
} from '@tomic/table-page/TablePage/viewCatalog';
import { expect, it, vi } from 'vitest';
import { compatibleViews } from './catalogViews';

vi.mock('@tomic/resource-ui/hooks/useDeclaredLanguages', () => ({
  useDeclaredLanguages: () => undefined,
}));

it('offers the same views as the table for hidden, constrained and unavailable columns', async () => {
  const store = new Store({ connect: false });
  const table = new Resource('atomic:table');
  const rows = new Resource('atomic:rows');
  const title = new Resource('atomic:title');
  const tags = new Resource('atomic:tags');
  const broken = new Resource('atomic:broken');

  await table.set(core.properties.isA, [dataBrowser.classes.table], false);
  await table.set(core.properties.classtype, rows.subject, false);
  await rows.set(
    core.properties.requires,
    [title.subject, broken.subject],
    false,
  );
  await rows.set(core.properties.recommends, [tags.subject], false);
  await rows.set(
    core.properties.constraints,
    {
      [tags.subject]: { class: dataBrowser.classes.tag },
    },
    false,
  );

  for (const field of [title, tags, broken]) {
    await field.set(core.properties.shortname, 'column', false);
    await field.set(core.properties.description, 'Column', false);
  }

  await title.set(core.properties.datatype, Datatype.STRING, false);
  await tags.set(core.properties.datatype, Datatype.RESOURCEARRAY, false);
  for (const resource of [table, rows, title, tags, broken])
    store.addResource(resource);

  const views: ViewManifest[] = [
    {
      id: 'tag-groups',
      type: 'collection-view',
      name: 'Tags',
      readOnly: true,
      bindings: {
        tags: {
          match: [
            {
              datatype: 'resource-array',
              classType: 'https://atomicdata.dev/classes/Tag',
            },
          ],
        },
      },
    },
    {
      id: 'dates',
      type: 'collection-view',
      name: 'Dates',
      readOnly: true,
      bindings: { due: { match: [{ datatype: 'date' }] } },
    },
  ];
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { result, unmount } = renderHook(
    () => useTableColumns(rows, [title.subject], vi.fn(), []),
    {
      wrapper: ({ children }) => (
        <StoreContext value={store}>{children}</StoreContext>
      ),
    },
  );

  try {
    expect(result.current.columnsReady).toBe(false);
    await waitFor(() => expect(result.current.columnsReady).toBe(true));
    const { columns, allColumns } = result.current;
    expect(columns.map(column => column.key)).toEqual([title.subject]);
    expect(allColumns.map(column => column.subject)).toEqual([
      title.subject,
      tags.subject,
    ]);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('1 of 3 columns'),
      [expect.stringContaining(broken.subject)],
    );
    const offered = views.filter(
      view => resolveView(view, allColumns).status === 'compatible',
    );
    expect(offered).toEqual([views[0]]);
    expect(await compatibleViews(store, table.subject, views)).toEqual(offered);
  } finally {
    unmount();
    error.mockRestore();
  }
});
