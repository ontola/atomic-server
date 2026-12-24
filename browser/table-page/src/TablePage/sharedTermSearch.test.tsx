// @vitest-environment jsdom
// @wc-ignore-file
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  core,
  Datatype,
  Resource,
  Store,
  StoreContext,
  taskSchema,
} from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../test/providers';
import { SelectCell } from './EditorCells/SelectCell.js';
import { subjectListCollection, useQuickFilter } from './useQuickFilter.js';

// What the app in Dutch shows for options whose stored name is English.
const DUTCH = vi.hoisted(() => new Map<string, string>());
vi.mock('@tomic/resource-ui/helpers/sharedTermLabel', () => ({
  sharedTermLabel: (subject: string) => DUTCH.get(subject),
}));
vi.mock('./useColumnConstraint.js', async original => ({
  ...(await original<typeof import('./useColumnConstraint.js')>()),
  useRowConstraint: () => ({ enum: [...DUTCH.keys()] }),
}));
vi.mock('@tomic/resource-ui/ResourceUIHost', async original => ({
  ...(await original<typeof import('@tomic/resource-ui/ResourceUIHost')>()),
  useSettings: () => ({ contentLanguage: 'nl' }),
}));

const { Todo, Doing } = taskSchema.tags;
const STATUS = taskSchema.properties.status;
const ROW = 'did:ad:row';
DUTCH.set(Todo, 'Te doen').set(Doing, 'Bezig');
// Not in jsdom.
HTMLElement.prototype.showPopover = () => {};

afterEach(cleanup);

async function setup() {
  const store = new Store({ connect: false });
  await Promise.all(
    [
      [Todo, { [core.properties.name]: 'Todo' }],
      [Doing, { [core.properties.name]: 'Doing' }],
      [ROW, { [core.properties.name]: 'Paint', [STATUS]: [Todo] }],
    ].map(async ([subject, values]) => {
      const resource = new Resource(subject as string);

      for (const [property, value] of Object.entries(values))
        await resource.set(property, value, false);
      resource.loading = false;
      store.addResource(resource);
    }),
  );
  const wrapper = ({ children }: { children: ReactNode }) => (
    <StoreContext value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        {children}
      </ThemeProvider>
    </StoreContext>
  );

  return { store, wrapper };
}

it('finds an option in the cell by the label it shows', async () => {
  const { store, wrapper } = await setup();
  const onChange = vi.fn();
  render(
    <SelectCell.Edit
      value={[]}
      onChange={onChange}
      property={STATUS}
      resource={store.getResourceLoading(ROW)}
    />,
    { wrapper },
  );
  const search = await screen.findByPlaceholderText('filter tags');
  fireEvent.change(search, { target: { value: 'te doen' } });
  expect(screen.queryByText('No results')).toBeNull();
  fireEvent.keyDown(search, { key: 'Enter' });
  await waitFor(() => expect(onChange).toHaveBeenCalledWith([Todo]));
});

it('finds a row in the quick filter by the label its option shows', async () => {
  const { wrapper } = await setup();
  const collection = subjectListCollection([ROW]);
  const columns = [
    {
      property: {
        subject: STATUS,
        shortname: 'status',
        datatype: Datatype.RESOURCEARRAY,
      } as never,
    },
  ];
  const { result } = renderHook(
    () => useQuickFilter(collection, columns, 'te doen'),
    { wrapper },
  );
  await waitFor(() => expect(result.current.matches).toEqual([ROW]));
});
