// @vitest-environment jsdom
// @wc-ignore-file
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { useRef, useState } from 'react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';

import {
  core,
  dataBrowser,
  Datatype,
  LoroLoader,
  type Property,
  Store,
  StoreContext,
  taskSchema,
} from '@tomic/react';
import { DropdownPortalContext } from '@tomic/ui/components/Dropdown/dropdownContext';
import { buildTheme, ThemeProvider } from '../../test/providers';
import { TableViewTabs } from './TableViewTabs.js';
import { VIEW_KIND_LABELS, type ViewKind } from './tableViewKinds.js';

// jsdom has no layout; the menu scrolls its selected item into view.
Element.prototype.scrollIntoView = () => undefined;

beforeAll(async () => {
  // As in TableCell.test.tsx: hand loro its WASM from disk.
  const wasm = await readFile(
    createRequire(import.meta.url).resolve('loro-crdt/web/loro_wasm_bg.wasm'),
  );
  const web = (await import('loro-crdt/web')) as unknown as {
    default: (opts: { module_or_path: Uint8Array }) => Promise<unknown>;
  };
  await web.default({ module_or_path: wasm });
  await LoroLoader.initializeLoro();
});

afterEach(cleanup);

let n = 0;

async function newView(store: Store, name: string, kind: string) {
  const view = await store.newResource({
    subject: `_new:view-${++n}`,
    noParent: true,
  });
  await view.set(core.properties.name, name, false);
  await view.set(dataBrowser.properties.viewKind, kind, false);

  return view.subject;
}

/**
 * The tab bar with the hook's view list stood in for: `createView` adds a
 * view named after its kind and switches to it, as `useTableView` does.
 */
function Harness({
  store,
  initial,
  setViewKind,
  allColumns,
}: {
  store: Store;
  initial: string[];
  setViewKind: (subject: string, kind: string) => void;
  allColumns: Property[];
}) {
  const portal = useRef<HTMLDivElement>(null);
  const [views, setViews] = useState(initial);
  const [active, setActive] = useState(initial[0]);

  const createView = (kind: ViewKind | string = 'table', label?: string) => {
    void newView(store, label ?? VIEW_KIND_LABELS[kind as ViewKind], kind).then(
      subject => {
        setViews(v => [...v, subject]);
        setActive(subject);
      },
    );
  };

  return (
    <StoreContext value={store}>
      <ThemeProvider
        theme={buildTheme(false, '#1b50d8')}
        hostOverrides={{ TaskListView: () => null }}
      >
        <DropdownPortalContext.Provider value={portal}>
          <TableViewTabs
            rowClass='https://example.com/classes/piece'
            views={views}
            activeView={active}
            setActiveView={setActive}
            reorderViews={setViews}
            createView={createView}
            setViewKind={setViewKind}
            duplicateView={() => undefined}
            deleteView={() => undefined}
            viewName=''
            renameView={() => undefined}
            allColumns={allColumns}
            columns={[]}
            derivedColumns={[]}
            showColumn={() => undefined}
            hideColumn={() => undefined}
            lockedColumns={new Set()}
            lockedReason=''
            canWrite
            quickAdd={undefined}
            setQuickAdd={() => undefined}
          />
          <div ref={portal} />
        </DropdownPortalContext.Provider>
      </ThemeProvider>
    </StoreContext>
  );
}

async function setup(
  views: Array<[string, string]>,
  allColumns: Property[] = [],
) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const subjects: string[] = [];

  for (const [name, kind] of views) {
    subjects.push(await newView(store, name, kind));
  }

  const setViewKind = vi.fn();
  render(
    <Harness
      store={store}
      initial={subjects}
      setViewKind={setViewKind}
      allColumns={allColumns}
    />,
  );

  return { setViewKind };
}

/** Clicking the active tab opens its menu. */
async function openMenu(tabName: string) {
  fireEvent.click(await screen.findByRole('tab', { name: tabName }));

  return screen.findByRole('menu');
}

it('adds a Calendar view from the only Table tab and keeps the table (#1806)', async () => {
  const { setViewKind } = await setup([['All pieces', 'table']]);

  const menu = await openMenu('All pieces');
  expect(within(menu).queryByText('Task list')).toBeNull();
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Calendar' }));

  await waitFor(() =>
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual([
      'All pieces',
      'Calendar',
    ]),
  );
  expect(setViewKind).not.toHaveBeenCalled();
  expect(
    screen.getByRole('tab', { name: 'Calendar' }).getAttribute('aria-selected'),
  ).toBe('true');
});

const taskColumns = [
  taskSchema.properties.status,
  taskSchema.properties.assignees,
].map(subject => ({
  subject,
  datatype: Datatype.RESOURCEARRAY,
  shortname: subject.split('/').pop()!,
  description: '',
}));

it('adds a Task list from + without replacing the Board or filtered table', async () => {
  const { setViewKind } = await setup(
    [
      ['Board', 'kanban'],
      ['Assigned to me', 'table'],
    ],
    taskColumns,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Add view' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Task list' }));

  await waitFor(() =>
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual([
      'Board',
      'Assigned to me',
      'Task list',
    ]),
  );
  expect(setViewKind).not.toHaveBeenCalled();
});

it('can change a duplicate table to Task list when its task columns are hidden', async () => {
  const { setViewKind } = await setup(
    [
      ['Assigned to me', 'table'],
      ['All tasks', 'table'],
    ],
    taskColumns,
  );
  const menu = await openMenu('Assigned to me');
  const choices = within(menu).getAllByRole('menuitem', { name: 'Task list' });
  expect(choices).toHaveLength(2);
  fireEvent.click(choices[1]);
  expect(setViewKind).toHaveBeenCalledWith(
    expect.stringMatching(/^_new:view-/),
    'tasks',
  );
});

it('offers no in-place change, and no delete, on the last table view', async () => {
  await setup([
    ['All pieces', 'table'],
    ['Calendar', 'calendar'],
  ]);

  const menu = await openMenu('All pieces');

  expect(within(menu).queryByText('Change this view to')).toBeNull();
  expect(
    within(menu)
      .getByRole('menuitem', { name: /Delete/ })
      .hasAttribute('disabled'),
  ).toBe(true);
});

it('offers an in-place change while another table view remains', async () => {
  const { setViewKind } = await setup([
    ['All pieces', 'table'],
    ['By author', 'table'],
  ]);

  const menu = await openMenu('All pieces');

  expect(within(menu).getByText('Change this view to')).toBeTruthy();
  // The change list sits after the add list; its Calendar is the second one.
  const calendars = within(menu).getAllByRole('menuitem', {
    name: 'Calendar',
  });
  expect(calendars).toHaveLength(2);
  fireEvent.click(calendars[1]);

  expect(setViewKind).toHaveBeenCalledWith(
    expect.stringMatching(/^_new:view-/),
    'calendar',
  );
});
