// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import {
  Collection,
  Datatype,
  Property,
  Resource,
  Store,
  StoreContext,
} from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import { createPropertyOnClass } from '../Kanban/createSelectProperty.js';
import { CalendarView } from './CalendarView.js';

vi.mock('../Kanban/createSelectProperty.js', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../Kanban/createSelectProperty.js')
  >()),
  createPropertyOnClass: vi.fn(),
}));
vi.mock('../ExpandedRowDialog.js', () => ({ ExpandedRowDialog: () => null }));

beforeEach(() => {
  vi.mocked(createPropertyOnClass).mockReset();
  // jsdom has no layout; these tests exercise readiness, not day sizing.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const name = {
  subject: 'https://example.com/name',
  shortname: 'name',
  datatype: Datatype.STRING,
} as Property;
const date = {
  subject: 'https://example.com/date',
  shortname: 'date',
  datatype: Datatype.DATE,
} as Property;

function setup({ ready = true, columns = [name] } = {}) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const collection = {
    totalMembers: 0,
    getAllMembers: async () => [],
  } as unknown as Collection;
  const tableClass = { subject: 'https://example.com/row' } as Resource;
  const setViewGroupBy = vi.fn();
  const props: Parameters<typeof CalendarView>[0] = {
    tableSubject: 'https://example.com/table',
    tableClass,
    allColumns: columns,
    collection,
    ready,
    viewGroupBy: undefined,
    setViewGroupBy,
    readOnly: false,
  };
  const renderCalendar = (overrides = {}) => (
    <StoreContext value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <CalendarView {...props} {...overrides} />
      </ThemeProvider>
    </StoreContext>
  );
  const result = render(renderCalendar());

  return {
    setViewGroupBy,
    update: (overrides: Partial<typeof props>) =>
      result.rerender(renderCalendar(overrides)),
  };
}

it('identifies date-column provisioning while its save is pending and renders after it completes', async () => {
  let release!: (subject: string) => void;
  vi.mocked(createPropertyOnClass).mockReturnValue(
    new Promise(resolve => {
      release = resolve;
    }),
  );
  const { setViewGroupBy, update } = setup();

  expect(
    screen.getByTestId('calendar-loading').getAttribute('data-readiness'),
  ).toBe('date-property');
  expect(screen.queryByTestId('calendar-view')).toBeNull();
  expect(createPropertyOnClass).toHaveBeenCalledTimes(1);
  expect(setViewGroupBy).not.toHaveBeenCalled();

  await act(async () => release(date.subject));
  expect(setViewGroupBy).toHaveBeenCalledWith(date.subject);
  update({ allColumns: [name, date], viewGroupBy: date.subject });

  await waitFor(() => expect(screen.getByTestId('calendar-view')).toBeTruthy());
  expect(screen.queryByTestId('calendar-loading')).toBeNull();
});

it('distinguishes an unready empty collection from date-column creation', async () => {
  const { update } = setup({ ready: false, columns: [name, date] });

  expect(
    screen.getByTestId('calendar-loading').getAttribute('data-readiness'),
  ).toBe('collection');
  expect(createPropertyOnClass).not.toHaveBeenCalled();

  update({ ready: true });
  await waitFor(() => expect(screen.getByTestId('calendar-view')).toBeTruthy());
});
