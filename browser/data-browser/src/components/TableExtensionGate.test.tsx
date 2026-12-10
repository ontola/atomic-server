// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { dataBrowser, syncablesSchema, type Resource } from '@tomic/react';
import { TableExtensionGate } from './TableExtensionGate';

const state = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  view: undefined as string | undefined,
  drive: 'drive' as string | undefined,
  findSchema: vi.fn(),
}));

function resource(subject: string) {
  return {
    subject,
    get: (property: string) => state.rows.get(subject)?.[property],
    getEntries: () => Object.entries(state.rows.get(subject) ?? {}),
  } as Resource;
}

const store = {
  driveOfSubject: () => state.drive,
  getDrive: () => state.drive,
};

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => store,
  useResourceSnapshot: (subject: string) => ({
    resource: resource(subject),
    loading: !state.rows.has(subject),
  }),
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
