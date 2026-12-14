// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, render, screen } from '@testing-library/react';
import { Suspense, useSyncExternalStore } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { dataBrowser, syncablesSchema, type Resource } from '@tomic/react';
import { TableExtensionGate } from './TableExtensionGate';

const state = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  view: undefined as string | undefined,
  drive: 'drive' as string | undefined,
  findSchema: vi.fn(),
}));

const handles = new Map<string, Resource>();
const snapshots = new Map<string, { resource: Resource }>();
const listeners = new Set<() => void>();

function resource(subject: string) {
  let handle = handles.get(subject);

  if (!handle) {
    handle = {
      subject,
      get: (property: string) => state.rows.get(subject)?.[property],
      getEntries: () => Object.entries(state.rows.get(subject) ?? {}),
    } as Resource;
    handles.set(subject, handle);
  }

  return handle;
}

function useSnapshot(subject: string) {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    () => {
      let snapshot = snapshots.get(subject);

      if (!snapshot) {
        snapshot = { resource: resource(subject) };
        snapshots.set(subject, snapshot);
      }

      return snapshot;
    },
  );
}

// Store notifications replace the snapshot while preserving the live Resource.
function publish(subject: string, values: Record<string, unknown>) {
  act(() => {
    state.rows.set(subject, values);
    snapshots.delete(subject);
    for (const listener of listeners) listener();
  });
}

const store = {
  driveOfSubject: () => state.drive,
  getDrive: () => state.drive,
};

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => store,
  useResourceSnapshot: useSnapshot,
  useResource: (subject: string) => useSnapshot(subject).resource,
  useDrive: () => [state.drive],
  useString: (row: Resource, key: string) => [row.get(key)],
  useArray: (row: Resource, key: string) => [row.get(key) ?? []],
  findSchema: state.findSchema,
}));
vi.mock('@tomic/resource-ui/ResourceUIHost', () => ({
  useResourceUIHost: () => ({ search: { view: state.view } }),
}));
vi.mock('../chunks/PluginRuns/SyncableTableExtension', () => ({
  SyncableTableExtension: () => <div>Sync extension</div>,
}));
vi.mock('@tomic/ui/components/Loader', () => ({
  LoaderBlock: () => <div>Loading</div>,
}));

function gate(embedded = false, viewSubject?: string) {
  return (
    <Suspense fallback='Loading'>
      <TableExtensionGate
        table={resource('table')}
        embedded={embedded}
        viewSubject={viewSubject}
      >
        {() => <input aria-label='Ordinary table' />}
      </TableExtensionGate>
    </Suspense>
  );
}

afterEach(() => {
  cleanup();
  state.rows.clear();
  handles.clear();
  snapshots.clear();
  state.view = undefined;
  state.drive = 'drive';
  state.findSchema.mockReset();
});

it('keeps the ordinary table mounted until its requested saved Sync view opens', async () => {
  state.rows.set('table', {
    [dataBrowser.properties.tableViews]: ['grid', 'sync'],
  });
  state.rows.set('grid', { [dataBrowser.properties.viewKind]: 'table' });
  state.rows.set('sync', { [dataBrowser.properties.viewKind]: 'syncables' });
  const result = render(gate());
  const grid = screen.getByRole('textbox');
  state.view = 'loading-view';
  result.rerender(gate());
  expect(screen.getByRole('textbox')).toBe(grid);
  state.view = 'sync';
  result.rerender(gate());
  expect(await screen.findByText('Sync extension')).toBeTruthy();
  result.rerender(gate(true));
  expect(screen.getByRole('textbox')).toBeTruthy();
  result.rerender(gate(true, 'sync'));
  expect(await screen.findByText('Sync extension')).toBeTruthy();
  expect(state.findSchema).not.toHaveBeenCalled();
});

it('loads native table filters for a canonical Syncables source in the ordinary grid', async () => {
  state.rows.set('table', {
    [syncablesSchema.properties['syncable-source-config']]: { version: 3 },
  });
  render(gate());
  expect(await screen.findByText('Sync extension')).toBeTruthy();
  expect(state.findSchema).not.toHaveBeenCalled();
});

it.each([true, false])(
  'checks the drive binding for legacy JSON before loading the extension (%s)',
  async bound => {
    state.rows.set('table', {
      'atomic:legacy-view': { version: 1, rowClass: 'class', columns: [] },
    });
    state.findSchema.mockResolvedValue({
      properties: {
        'syncable-collection-view': bound
          ? 'atomic:legacy-view'
          : 'different-property',
      },
    });
    render(gate());
    if (bound) expect(await screen.findByText('Sync extension')).toBeTruthy();
    else expect(await screen.findByRole('textbox')).toBeTruthy();
  },
);

it('can render an ordinary table with versioned JSON before a drive is selected', () => {
  state.drive = undefined;
  state.rows.set('table', { metadata: { version: 3 } });
  render(gate());
  expect(screen.getByRole('textbox')).toBeTruthy();
  expect(state.findSchema).not.toHaveBeenCalled();
});

it('reacts when the saved kind or table metadata changes on an existing handle', async () => {
  const prop = dataBrowser.properties.viewKind;
  const views = { [dataBrowser.properties.tableViews]: ['saved'] };
  state.rows.set('table', views);
  state.rows.set('saved', { [prop]: 'table' });
  render(gate());
  expect(screen.getByRole('textbox')).toBeTruthy();

  publish('saved', { [prop]: 'syncables' });
  expect(await screen.findByText('Sync extension')).toBeTruthy();
  publish('saved', { [prop]: 'table' });
  expect(await screen.findByRole('textbox')).toBeTruthy();

  publish('table', {
    ...views,
    [syncablesSchema.properties['syncable-source-config']]: { version: 3 },
  });
  expect(await screen.findByText('Sync extension')).toBeTruthy();
});

it('recognizes a legacy binding after the table drive hydrates on the same handle', async () => {
  state.drive = undefined;
  const descriptor = {
    'atomic:old-view': { version: 1, rowClass: 'item', columns: [] },
  };
  state.rows.set('table', descriptor);
  state.findSchema.mockResolvedValue({
    properties: { 'syncable-collection-view': 'atomic:old-view' },
  });
  render(gate());
  expect(screen.getByRole('textbox')).toBeTruthy();

  publish('table', {
    ...descriptor,
    'https://atomicdata.dev/properties/drive': 'hydrated-drive',
  });
  expect(await screen.findByText('Sync extension')).toBeTruthy();
});
