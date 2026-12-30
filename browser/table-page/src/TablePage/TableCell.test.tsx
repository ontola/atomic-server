// @vitest-environment jsdom
// @wc-ignore-file
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { StrictMode } from 'react';
import {
  beforeAll,
  beforeEach,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';

import {
  Datatype,
  commits,
  core,
  taskSchema,
  type JSONObject,
  type JSONValue,
  LoroLoader,
  Store,
  StoreContext,
  type Property,
  Resource,
} from '@tomic/react';
import { FancyTable } from '@tomic/resource-ui/chunks/TableEditor/index';
import { buildTheme, ThemeProvider } from '../../test/providers';
import { TableCell } from './TableCell.js';
import { TableRow } from './TableRow.js';
import { subjectListCollection } from './useQuickFilter.js';

// jsdom has no layout, so the grid's height probe would hand react-window a
// zero-height viewport and no row would render.
vi.mock('react-virtualized-auto-sizer', () => ({
  AutoSizer: ({
    renderProp,
  }: {
    renderProp: (props: { height: number }) => React.ReactNode;
  }) => renderProp({ height: 400 }),
}));
vi.mock('./helpers/useColumnLabel', () => ({ useColumnLabel: () => 'Day' }));

const toastError = vi.hoisted(() => vi.fn());
vi.mock('react-hot-toast', () => ({ default: { error: toastError } }));

const DAY = 'https://example.com/properties/day';
const STORED = '2026-09-25';
const ROW_CLASS = 'https://example.com/classes/row';
const fetchResource = vi.fn<typeof fetch>(async input => {
  throw new Error(
    `Unexpected HTTP request in a TableCell test: ${String(input)}`,
  );
});

const dayProperty: Property = {
  subject: DAY,
  datatype: Datatype.DATE,
  shortname: 'day',
  description: '',
};

beforeAll(async () => {
  // The app's vite config sends every `loro-crdt` import to the `web` build,
  // which fetches its WASM over HTTP. Hand it the file from disk instead;
  // the loader's own init then finds it initialized.
  const wasm = await readFile(
    createRequire(import.meta.url).resolve('loro-crdt/web/loro_wasm_bg.wasm'),
  );
  const web = (await import('loro-crdt/web')) as unknown as {
    default: (opts: { module_or_path: Uint8Array }) => Promise<unknown>;
  };
  await web.default({ module_or_path: wasm });
  await LoroLoader.initializeLoro();

  class ResizeObserverStub {
    public observe() {}
    public unobserve() {}
    public disconnect() {}
  }

  globalThis.ResizeObserver =
    ResizeObserverStub as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  fetchResource.mockClear();
  toastError.mockClear();
});
afterEach(() => {
  cleanup();
  expect(fetchResource).not.toHaveBeenCalled();
});

async function renderDateCell(): Promise<Resource> {
  return renderCell(dayProperty, STORED);
}

async function renderCell(
  property: Property,
  stored: JSONValue,
  options: {
    languageTag?: string;
    contentLanguage?: string;
    /** What the row's class says about the column. */
    constraint?: JSONObject;
    /** Other values of the row. */
    values?: Record<string, JSONValue>;
  } = {},
): Promise<Resource> {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.injectFetch(fetchResource);

  // `connect: false` disables WebSockets, not HTTP metadata reads. Supply both
  // the edited column and the creation timestamp property before the first edit.
  for (const definition of [
    property,
    {
      subject: commits.properties.createdAt,
      datatype: Datatype.TIMESTAMP,
      shortname: 'createdAt',
      description: 'Creation timestamp',
    },
  ]) {
    const metadata = new Resource(definition.subject);
    metadata.applyHydratedValues([
      [core.properties.isA, [core.classes.property]],
      [core.properties.datatype, definition.datatype],
      [core.properties.shortname, definition.shortname],
      [core.properties.description, definition.description],
    ]);
    store.addResource(metadata);
  }

  // A `_new:` row stays local; these tests never persist to a server.
  const row = await store.newResource({
    subject: '_new:day-row',
    noParent: true,
  });
  await row.set(property.subject, stored, false);

  for (const [prop, value] of Object.entries(options.values ?? {})) {
    await row.set(prop, value, false);
  }

  if (options.constraint) {
    const rowClass = new Resource(ROW_CLASS);
    rowClass.applyHydratedValues([
      [core.properties.isA, [core.classes.class]],
      [core.properties.shortname, 'row'],
      [core.properties.constraints, { [property.subject]: options.constraint }],
    ]);
    store.addResource(rowClass);
    await row.set(core.properties.isA, [ROW_CLASS], false);
  }

  // StrictMode as the app runs it: an editor that stores on unmount must not
  // store when React only re-runs its effects.
  render(
    <StrictMode>
      <StoreContext value={store}>
        <ThemeProvider
          theme={buildTheme(false, '#1b50d8')}
          settings={{ contentLanguage: options.contentLanguage ?? 'en' }}
        >
          <FancyTable
            columns={['title', 'day']}
            itemCount={1}
            columnToKey={String}
            labelledBy='table-title'
            HeadingComponent={() => <></>}
            NewColumnButtonComponent={() => null}
          >
            {() => (
              <TableCell
                rowIndex={0}
                columnIndex={1}
                subject={row.subject}
                property={property}
                languageTag={options.languageTag}
              />
            )}
          </FancyTable>
        </ThemeProvider>
      </StoreContext>
    </StrictMode>,
  );

  return row;
}

function editedCell(): HTMLElement {
  const cell = document.querySelector(
    '[aria-rowindex="2"] > [aria-colindex="2"]',
  );

  if (!cell) {
    throw new Error('No cell rendered');
  }

  return cell as HTMLElement;
}

/** Select the cell (not editing yet) and type one character on it. */
async function typeOnSelectedCell(key: string) {
  fireEvent.mouseDown(editedCell());
  fireEvent.click(editedCell());
  expect(screen.queryByRole('textbox')).toBeNull();

  await act(async () => {
    fireEvent.keyDown(editedCell(), { key });
  });
  await settle();
}

/** Lets the cell's async writes (`resource.set`, the debounced save) land. */
async function settle() {
  await act(() => new Promise(resolve => setTimeout(resolve, 300)));
}

const TAGLINE = 'https://example.com/properties/tagline';
const localizedProperty: Property = {
  subject: TAGLINE,
  datatype: Datatype.LOCALIZEDTEXT,
  shortname: 'tagline',
  description: '',
};

function openCellEditor(): HTMLInputElement {
  fireEvent.mouseDown(editedCell());
  fireEvent.click(editedCell());
  fireEvent.keyDown(editedCell(), { key: 'Enter' });

  return screen.getByRole('textbox') as HTMLInputElement;
}

describe('localized cells preserve languages changed since their last render', () => {
  it.each([
    ['content language', { contentLanguage: 'nl' }],
    ['split column', { languageTag: 'nl' }],
  ])('edits only Dutch in a %s cell', async (_label, options) => {
    const row = await renderCell(localizedProperty, { en: 'Hello' }, options);
    await act(async () => {
      await row.set(commits.properties.createdAt, 1, false);
    });
    const input = openCellEditor();
    expect(input.value).toBe('');

    await act(async () => {
      // Real Loro state advances before React has rendered the notification.
      // A render-time whole-map copy must not undo those unrelated edits.
      const update = row.set(
        TAGLINE,
        { en: 'New English', de: 'Guten Tag' },
        false,
      );
      fireEvent.change(input, { target: { value: 'Hallo' } });
      await update;
    });

    await waitFor(() =>
      expect(row.get(TAGLINE)).toEqual({
        en: 'New English',
        nl: 'Hallo',
        de: 'Guten Tag',
      }),
    );
    expect(screen.getByRole('textbox')).toBe(input);
    expect(input.value).toBe('Hallo');
  });

  it('clears only the edited locale after another language changes', async () => {
    const row = await renderCell(
      localizedProperty,
      { en: 'Hello', nl: 'Hallo' },
      { languageTag: 'nl' },
    );
    await act(async () => {
      await row.set(commits.properties.createdAt, 1, false);
    });
    const input = openCellEditor();

    await act(async () => {
      const update = row.set(
        TAGLINE,
        { en: 'New English', nl: 'Hallo', de: 'Guten Tag' },
        false,
      );
      fireEvent.change(input, { target: { value: '' } });
      await update;
    });

    await waitFor(() =>
      expect(row.get(TAGLINE)).toEqual({
        en: 'New English',
        de: 'Guten Tag',
      }),
    );
  });

  it('merges at the write boundary after the creation timestamp resolves', async () => {
    const row = await renderCell(
      localizedProperty,
      { en: 'Hello', nl: 'Old Dutch' },
      { languageTag: 'nl' },
    );
    const input = openCellEditor();
    let releaseTimestamp!: () => void;
    let timestampStarted!: () => void;
    const timestampGate = new Promise<void>(resolve => {
      releaseTimestamp = resolve;
    });
    const timestampWritten = new Promise<void>(resolve => {
      timestampStarted = resolve;
    });
    const originalSet = row.set.bind(row);
    const set = vi.spyOn(row, 'set').mockImplementation(async (...args) => {
      await originalSet(...args);

      if (args[0] === commits.properties.createdAt) {
        timestampStarted();
        await timestampGate;
      }
    });

    try {
      fireEvent.change(input, { target: { value: 'Hallo' } });
      await act(async () => timestampWritten);
      expect(row.get(commits.properties.createdAt)).toEqual(expect.any(Number));
      // The local edit has entered onChange, but has not written its map yet.
      expect(row.get(TAGLINE)).toEqual({ en: 'Hello', nl: 'Old Dutch' });
      await act(async () => {
        await row.set(
          TAGLINE,
          { en: 'New English', nl: 'Old Dutch', de: 'Guten Tag' },
          false,
        );
        releaseTimestamp();
      });

      await waitFor(() =>
        expect(row.get(TAGLINE)).toEqual({
          en: 'New English',
          nl: 'Hallo',
          de: 'Guten Tag',
        }),
      );
      expect(input.value).toBe('Hallo');
    } finally {
      releaseTimestamp();
      set.mockRestore();
    }
  });

  it('keeps new translations when the first type-over character opens the editor', async () => {
    const row = await renderCell(
      localizedProperty,
      { en: 'Hello', nl: 'Old Dutch' },
      { languageTag: 'nl' },
    );
    await act(async () => {
      await row.set(commits.properties.createdAt, 1, false);
    });
    fireEvent.mouseDown(editedCell());
    fireEvent.click(editedCell());
    expect(screen.queryByRole('textbox')).toBeNull();

    await act(async () => {
      const update = row.set(
        TAGLINE,
        { en: 'New English', nl: 'Old Dutch', de: 'Guten Tag' },
        false,
      );
      fireEvent.keyDown(editedCell(), { key: 'H' });
      await update;
    });

    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('H');
    fireEvent.change(input, { target: { value: 'Hallo' } });
    await waitFor(() =>
      expect(row.get(TAGLINE)).toEqual({
        en: 'New English',
        nl: 'Hallo',
        de: 'Guten Tag',
      }),
    );
  });
});

it('keeps a member draft on refresh but never carries it into a replacement member', async () => {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.injectFetch(fetchResource);
  const property: Property = {
    subject: core.properties.name,
    datatype: Datatype.STRING,
    shortname: 'name',
    description: '',
  };
  const a = await store.newResource({
    subject: '_new:member-a',
    noParent: true,
  });
  const b = await store.newResource({
    subject: '_new:member-b',
    noParent: true,
  });

  for (const [row, name] of [
    [a, 'Alpha'],
    [b, 'Beta'],
  ] as const) {
    await row.set(core.properties.name, name, false);
    await row.set(commits.properties.createdAt, Date.now(), false);
    vi.spyOn(row, 'save').mockResolvedValue('offline');
  }

  const columns = [{ key: property.subject, property }];

  const ui = (subject: string) => {
    const collection = subjectListCollection([subject]);

    return (
      <StoreContext value={store}>
        <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
          <FancyTable
            columns={columns}
            itemCount={1}
            // Collection members occupy the same indexed slot after a query
            // changes. Their resolved resource is the cell's true identity.
            itemKey={index => `member-${index}`}
            columnToKey={column => column.key}
            labelledBy='table-title'
            HeadingComponent={() => <></>}
            NewColumnButtonComponent={() => null}
          >
            {() => (
              <TableRow collection={collection} index={0} columns={columns} />
            )}
          </FancyTable>
        </ThemeProvider>
      </StoreContext>
    );
  };

  const { rerender } = render(ui(a.subject));
  await waitFor(() => expect(editedCell().textContent).toBe('Alpha'));
  fireEvent.mouseDown(editedCell());
  fireEvent.click(editedCell());
  fireEvent.keyDown(editedCell(), { key: 'Enter' });
  const input = screen.getByRole('textbox') as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'Alpha draft' } });
  await waitFor(() => expect(a.get(core.properties.name)).toBe('Alpha draft'));

  await act(async () => rerender(ui(a.subject)));
  expect(screen.getByRole('textbox')).toBe(input);
  expect(input.value).toBe('Alpha draft');

  await act(async () => rerender(ui(b.subject)));
  const replacement = screen.getByRole('textbox') as HTMLInputElement;
  fireEvent.change(replacement, { target: { value: `${replacement.value}!` } });
  await waitFor(() => expect(b.get(core.properties.name)).toBe('Beta!'));
  expect(replacement).not.toBe(input);
  expect(a.get(core.properties.name)).toBe('Alpha draft');
});

describe('typing on a selected date cell (#1822)', () => {
  it('opens the editor with the character and keeps the stored date', async () => {
    const row = await renderDateCell();

    await typeOnSelectedCell('2');

    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('2');
    expect(row.get(DAY)).toBe(STORED);
  });

  it('keeps the stored date when the edit is abandoned with Escape', async () => {
    const row = await renderDateCell();

    await typeOnSelectedCell('2');
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    });
    await settle();

    expect(screen.queryByRole('textbox')).toBeNull();
    expect(row.get(DAY)).toBe(STORED);
    expect(editedCell().textContent).toMatch(/25.*2026|2026.*25/);
  });

  it('lets Escape discard a date chosen from the calendar', async () => {
    const row = await renderDateCell();
    const input = openCellEditor();
    const initial = input.value;
    fireEvent.keyDown(input, { key: 'ArrowDown', altKey: true });

    const calendar = await screen.findByRole('dialog');
    fireEvent.click(calendar.querySelector('[data-date="2026-09-26"]')!);
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.value).not.toBe(initial);
    expect(row.get(DAY)).toBe(STORED);

    await pressOnEditor('Escape', input);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(row.get(DAY)).toBe(STORED);
  });

  it('stores the date once the typed text is committed', async () => {
    const row = await renderDateCell();

    await typeOnSelectedCell('2');
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '2026-10-2' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });

    await waitFor(() => expect(row.get(DAY)).toBe('2026-10-02'));
    expect(row.get(commits.properties.createdAt)).toEqual(expect.any(Number));
  });
});

const COUNT = 'https://example.com/properties/count';
const RATIO = 'https://example.com/properties/ratio';
const AT = 'https://example.com/properties/at';

const countProperty: Property = {
  subject: COUNT,
  datatype: Datatype.INTEGER,
  shortname: 'count',
  description: '',
};

const ratioProperty: Property = {
  subject: RATIO,
  datatype: Datatype.FLOAT,
  shortname: 'ratio',
  description: '',
};

const atProperty: Property = {
  subject: AT,
  datatype: Datatype.TIMESTAMP,
  shortname: 'at',
  description: '',
};

// The editor displays the local date and time.
const STORED_AT = new Date(2026, 8, 25, 14, 30).getTime();

async function pressOnEditor(key: string, target: Element) {
  await act(async () => {
    fireEvent.keyDown(target, { key });
  });
  await settle();
}

describe('typing on a selected timestamp cell (#1825)', () => {
  it('keeps the first digit in the draft and stores the complete time on Tab', async () => {
    const row = await renderCell(atProperty, STORED_AT);

    await typeOnSelectedCell('2');
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('2');
    expect(row.get(AT)).toBe(STORED_AT);

    fireEvent.change(input, { target: { value: '2026-10-2 17:45' } });
    expect(row.get(AT)).toBe(STORED_AT);
    await pressOnEditor('Tab', input);
    expect(row.get(AT)).toBe(new Date(2026, 9, 2, 17, 45).getTime());
  });

  it('opens on the stored time when the character cannot start a date', async () => {
    const row = await renderCell(atProperty, STORED_AT);

    await typeOnSelectedCell('x');
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toMatch(/14:30$/);
    expect(row.get(AT)).toBe(STORED_AT);
  });

  it('keeps the stored time when the edit is abandoned with Escape', async () => {
    const row = await renderCell(atProperty, STORED_AT);

    await typeOnSelectedCell('2');
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '2026-10-2 17:45' } });
    await pressOnEditor('Escape', input);

    expect(screen.queryByRole('textbox')).toBeNull();
    expect(row.get(AT)).toBe(STORED_AT);
  });

  it('removes the timestamp when committing an empty editor', async () => {
    const row = await renderCell(atProperty, STORED_AT);
    const input = openCellEditor();

    fireEvent.change(input, { target: { value: '' } });
    expect(row.get(AT)).toBe(STORED_AT);
    await pressOnEditor('Enter', input);
    expect(row.get(AT)).toBeUndefined();
  });
});

describe('typing on a selected number cell (#1825)', () => {
  it('ignores a letter on an integer cell and opens on the stored value', async () => {
    const row = await renderCell(countProperty, 42);

    await typeOnSelectedCell('a');

    expect(row.get(COUNT)).toBe(42);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('42');

    await pressOnEditor('Escape', screen.getByRole('textbox'));
    expect(row.get(COUNT)).toBe(42);
  });

  it('seeds an integer cell with a digit, and Enter stores it', async () => {
    const row = await renderCell(countProperty, 42);

    await typeOnSelectedCell('7');

    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('7');
    expect(row.get(COUNT)).toBe(42);

    await pressOnEditor('Enter', input);
    await waitFor(() => expect(row.get(COUNT)).toBe(7));
  });

  it('keeps the stored integer when a seeded edit is abandoned with Escape', async () => {
    const row = await renderCell(countProperty, 42);

    await typeOnSelectedCell('7');
    await pressOnEditor('Escape', screen.getByRole('textbox'));

    expect(screen.queryByRole('textbox')).toBeNull();
    expect(row.get(COUNT)).toBe(42);
  });

  it('stores nothing for a partial number, only the finished one', async () => {
    const row = await renderCell(ratioProperty, 1.5);

    await typeOnSelectedCell('-');

    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('-');
    expect(row.get(RATIO)).toBe(1.5);

    fireEvent.change(input, { target: { value: '-2.' } });
    await settle();
    expect(row.get(RATIO)).toBe(1.5);

    fireEvent.change(input, { target: { value: '-2.25' } });
    await pressOnEditor('Tab', input);
    await waitFor(() => expect(row.get(RATIO)).toBe(-2.25));
  });

  it('ignores a letter on a float cell', async () => {
    const row = await renderCell(ratioProperty, 1.5);

    await typeOnSelectedCell('x');

    expect(row.get(RATIO)).toBe(1.5);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('1.5');
  });
});

describe('a number column with a range (#1976, #1984)', () => {
  it.each([
    ['below a minimum of zero', '-2', { minimum: 0 }],
    ['above the maximum', '6', { minimum: 1, maximum: 5 }],
  ])('refuses a value %s and says why', async (_, typed, constraint) => {
    const row = await renderCell(countProperty, 2, { constraint });

    await typeOnSelectedCell(typed[0]);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: typed } });
    await pressOnEditor('Tab', input);

    expect(row.get(COUNT)).toBe(2);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0][0]).toMatch(/^Day: Must be at/);
  });

  it('stores the bounds themselves', async () => {
    const row = await renderCell(countProperty, 2, {
      constraint: { minimum: 0, maximum: 5 },
    });

    await typeOnSelectedCell('0');
    await pressOnEditor('Tab', screen.getByRole('textbox'));

    await waitFor(() => expect(row.get(COUNT)).toBe(0));
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe('closing the cell editor', () => {
  it('saves the edit locally at once instead of after the typing debounce', async () => {
    const row = await renderCell(countProperty, 42);
    const save = vi
      .spyOn(row.__internalObject, 'save')
      .mockResolvedValue('persisted');

    await typeOnSelectedCell('7');
    save.mockClear();

    await act(async () => {
      fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    });
    // Well inside the 200 ms debounce.
    await act(() => new Promise(resolve => setTimeout(resolve, 50)));

    expect(row.get(COUNT)).toBe(7);
    expect(save).toHaveBeenCalledWith({ background: true, localFirst: true });
  });
});

describe('the due date of a repeating task', () => {
  const { dueDate, repeat, repeatOn, routineLog } = taskSchema.properties;
  const due: Property = {
    subject: dueDate,
    datatype: Datatype.DATE,
    shortname: 'due-date',
    description: '',
  };
  const shown = (y: number, m: number, d: number) =>
    new Date(y, m - 1, d).toLocaleDateString();

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 11, 28, 12), toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the deadline of this week and changes its day', async () => {
    const row = await renderCell(due, '2026-12-28', {
      values: {
        [repeat]: [taskSchema.intervals.weekly],
        [repeatOn]: '2026-12-27',
      },
    });
    expect(editedCell().textContent).toBe(shown(2027, 1, 3));

    fireEvent.mouseDown(editedCell());
    fireEvent.click(editedCell());
    fireEvent.keyDown(editedCell(), { key: 'Enter' });
    const input = editedCell().querySelector('input')!;
    expect(input.value).toContain('2027');
    fireEvent.change(input, { target: { value: '2027-01-01' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await settle();
    expect(row.get(repeatOn)).toBe('2027-01-01');
    expect(row.get(dueDate)).toBe('2026-12-28');
    expect(editedCell().textContent).toBe(shown(2027, 1, 1));
  });

  it.each([
    ['daily', { [repeat]: [taskSchema.intervals.daily] }],
    [
      'an interval after the last time',
      {
        [repeat]: [taskSchema.intervals.weekly],
        [routineLog]: [
          {
            kind: 'plan',
            id: 'plan',
            at: new Date(2026, 11, 28).getTime(),
            rule: 'weekly',
            from: 'last',
            target: 1,
            unit: '',
            personal: false,
          },
        ],
      },
    ],
  ])('cannot be edited when it repeats %s', async (_name, values) => {
    const row = await renderCell(due, '2026-12-01', { values });
    expect(editedCell().textContent).toBe(shown(2026, 12, 28));
    fireEvent.mouseDown(editedCell());
    fireEvent.click(editedCell());
    fireEvent.keyDown(editedCell(), { key: 'Enter' });
    expect(editedCell().querySelector('input')).toBeNull();
    expect(row.get(dueDate)).toBe('2026-12-01');
    expect(row.get(repeatOn)).toBeUndefined();
  });
});
