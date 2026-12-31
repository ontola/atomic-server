// @vitest-environment jsdom
// @wc-ignore-file
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  Collection,
  Datatype,
  LoroLoader,
  Resource,
  Store,
  StoreContext,
  type Property,
} from '@tomic/react';
import { buildTheme, ThemeProvider } from '../../../test/providers';
import { TimerToolbar } from './TimerToolbar.js';

beforeAll(async () => {
  const wasm = await readFile(
    createRequire(import.meta.url).resolve('loro-crdt/web/loro_wasm_bg.wasm'),
  );
  const web = (await import('loro-crdt/web')) as unknown as {
    default: (opts: { module_or_path: Uint8Array }) => Promise<unknown>;
  };
  await web.default({ module_or_path: wasm });
  await LoroLoader.initializeLoro();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const property = (shortname: string): Property => ({
  subject: `_new:prop-${shortname}`,
  datatype: Datatype.TIMESTAMP,
  shortname,
  description: '',
});
const START = property('start');
const END = property('end');

it('stops a running entry that the view hides', async () => {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });

  const make = async (subject: string, values: Record<string, number> = {}) => {
    const row = await store.newResource({ subject, noParent: true });

    for (const [prop, value] of Object.entries(values)) {
      await row.set(prop, value, false);
    }

    return row;
  };

  await make('_new:table');
  const hidden = await make('_new:hidden', { [START.subject]: 1000 });
  const finished = await make('_new:finished', {
    [START.subject]: 1000,
    [END.subject]: 2000,
  });

  // Answers with the whole table only when asked without a filter.
  vi.spyOn(Collection.prototype, 'refresh').mockResolvedValue();
  vi.spyOn(Collection.prototype, 'getAllMembers').mockImplementation(
    async function (this: Collection) {
      return this.filters?.length ? [] : [hidden.subject, finished.subject];
    },
  );
  vi.spyOn(Resource.prototype, 'save').mockResolvedValue(undefined as never);

  const createRow = vi.fn(async () => finished);
  const onEntryCreated = vi.fn();

  render(
    <StoreContext value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <TimerToolbar
          tableSubject='_new:table'
          startProp={START}
          endProp={END}
          exclusive
          setExclusive={() => undefined}
          createRow={createRow}
          onEntryCreated={onEntryCreated}
        />
      </ThemeProvider>
    </StoreContext>,
  );

  fireEvent.change(screen.getByTestId('timer-new-input'), {
    target: { value: 'Brake check' },
  });
  fireEvent.click(screen.getByTestId('timer-start-new'));

  await waitFor(() =>
    expect(hidden.get(END.subject)).toEqual(expect.any(Number)),
  );
  expect(finished.get(END.subject)).toBe(2000);
  await waitFor(() => expect(onEntryCreated).toHaveBeenCalledOnce());
  expect(createRow).toHaveBeenCalledExactlyOnceWith('Brake check', {
    [START.subject]: expect.any(Number),
  });
});
