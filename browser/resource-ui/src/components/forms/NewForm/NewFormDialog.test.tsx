// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  core,
  Datatype,
  Resource,
  server,
  Store,
  StoreContext,
} from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../../test/providers';

vi.mock('../../../ResourceUIHost.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../ResourceUIHost.js')>()),
  useResourceNavigation: () => ({ constructOpenURL: (s: string) => s }),
  useNavigateWithTransition: () => () => undefined,
  useSettings: () => ({ drive: 'https://example.com' }),
}));
vi.mock('../ResourceSelector/index.js', () => ({
  ResourceSelector: ({ parent }: { parent: string }) => (
    <span data-testid='new-item-goes-under'>{parent}</span>
  ),
}));
// Its dialog lists the files of a drive. What matters here is a new one.
vi.mock('../FilePicker/FilePickerDialog.js', () => ({
  FilePickerDialog: ({
    show,
    onNewFilePicked,
  }: {
    show: boolean;
    onNewFilePicked: (file: File) => void;
  }) =>
    show && (
      <button onClick={() => onNewFilePicked(new File(['x'], 'soup.txt'))}>
        soup.txt
      </button>
    ),
}));

import { NewFormDialog } from './NewFormDialog.js';

afterEach(cleanup);

const at = (name: string) => `https://example.com/${name}`;
const { properties: p, classes } = core;

function add(store: Store, subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as never);
  resource.loading = false;
  store.addResource(resource);

  return resource;
}

const ME = `did:ad:agent:${'A'.repeat(43)}`;

/** A recipe with a kind to choose, and what a form of it does. */
async function edit(writers = [ME], called: object = { [p.name]: 'Pea soup' }) {
  const store = new Store({ connect: false });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: ME } as never);
  const addProperty = (
    subject: string,
    shortname: string,
    datatype: string,
    more = {},
  ) =>
    add(store, subject, {
      [p.isA]: [classes.property],
      [p.shortname]: shortname,
      [p.datatype]: datatype,
      [p.description]: shortname,
      ...more,
    });
  addProperty(p.name, 'name', Datatype.STRING);
  addProperty(at('kind'), 'kind', Datatype.RESOURCEARRAY, {
    [p.name]: 'Soort',
  });
  addProperty(at('tags'), 'tags', Datatype.RESOURCEARRAY, {
    [p.name]: 'Labels',
  });
  addProperty(at('photo'), 'photo', Datatype.ATOMIC_URL, {
    [p.name]: 'Foto',
    [p.classtype]: server.classes.file,
  });
  addProperty(at('of'), 'of', Datatype.ATOMIC_URL, { [p.name]: 'Boek' });
  for (const tag of ['soup', 'cake', 'hot', 'quick'])
    add(store, at(tag), { [p.name]: tag });
  add(store, at('recipe'), {
    [p.isA]: [classes.class],
    [p.shortname]: 'recipe',
    [p.name]: 'Recipe',
    [p.requires]: [p.name],
    [p.recommends]: [at('kind'), at('tags'), at('photo'), at('of')],
    [p.constraints]: {
      [at('kind')]: { enum: [at('soup'), at('cake')], maxItems: 1 },
      [at('tags')]: { enum: [at('hot'), at('quick')] },
    },
  });
  const values = { ...called, [at('kind')]: [at('soup')] };
  const row = add(store, at('row'), {
    [p.isA]: [at('recipe')],
    [p.parent]: at('table'),
    [p.write]: writers,
    ...values,
  });
  const draft = new Resource(at('draft'), true);
  await draft.set(p.isA, [at('recipe')], false);
  await draft.set(p.parent, at('table'), false);
  for (const [property, value] of Object.entries(values))
    await draft.set(property, value, false);
  store.addResource(draft);
  vi.spyOn(store, 'newResource').mockResolvedValue(draft as never);
  const saved = vi.spyOn(row, 'save').mockResolvedValue(undefined as never);
  const done = { saved: vi.fn(), cancelled: vi.fn() };
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme()}>
        <NewFormDialog
          simple
          classSubject={at('recipe')}
          parent={at('table')}
          edits={at('row')}
          initialProps={values}
          onSaveClick={done.saved}
          onCancel={done.cancelled}
        />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  await screen.findByText('Save');

  return { store, row, saved, done };
}

it('calls a row without a name what a row of its table is called', async () => {
  await edit([ME], {});

  expect(screen.getByRole('heading').textContent).toBe('Edit Recipe');
});

it('shows the columns of a row by name, and nothing technical', async () => {
  await edit();

  expect(screen.getByRole('heading').textContent).toBe('Edit Pea soup');
  expect(await screen.findByText('Soort')).toBeTruthy();
  expect(screen.getByText('Labels')).toBeTruthy();
  expect(screen.queryByText('Advanced')).toBeNull();
  expect(screen.queryByTitle('Show helper')).toBeNull();
});

it('changes the row on Save only, with the options of a select in sight', async () => {
  const { row, saved, done } = await edit();
  fireEvent.change(await screen.findByRole('combobox'), {
    target: { value: at('cake') },
  });
  fireEvent.click(screen.getByLabelText('quick'));
  expect(row.get(at('kind'))).toEqual([at('soup')]);
  expect(row.get(at('tags'))).toBeUndefined();

  await waitFor(() =>
    expect(screen.getByText<HTMLButtonElement>('Save').disabled).toBe(false),
  );
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(done.saved).toHaveBeenCalledWith(at('row')));
  expect(saved).toHaveBeenCalledOnce();
  expect(row.get(at('kind'))).toEqual([at('cake')]);
  expect(row.get(at('tags'))).toEqual([at('quick')]);
  expect(row.get(p.name)).toBe('Pea soup');
});

it('cannot be saved without a name', async () => {
  const { row, saved } = await edit();
  const name = await screen.findByDisplayValue('Pea soup');
  fireEvent.change(name, { target: { value: '' } });

  await waitFor(() =>
    expect(screen.getByText<HTMLButtonElement>('Save').disabled).toBe(true),
  );
  fireEvent.submit(name.closest('form')!);
  expect(row.get(p.name)).toBe('Pea soup');
  expect(saved).not.toHaveBeenCalled();
});

it('puts a new file and a new linked item under the row, not under the draft', async () => {
  const { store, row, done } = await edit();
  const upload = vi
    .spyOn(store, 'uploadFiles')
    .mockResolvedValue([at('file')] as never);
  expect(
    (await screen.findAllByTestId('new-item-goes-under')).map(
      each => each.textContent,
    ),
  ).toEqual([at('row')]);

  fireEvent.click(await screen.findByText(/select file/i));
  fireEvent.click(await screen.findByText('soup.txt'));
  await waitFor(() => expect(upload).toHaveBeenCalled());
  expect(upload.mock.calls[0][1]).toBe(at('row'));

  await screen.findByDisplayValue(at('file'));
  await waitFor(() =>
    expect(screen.getByText<HTMLButtonElement>('Save').disabled).toBe(false),
  );
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(done.saved).toHaveBeenCalled());
  expect(row.get(at('photo'))).toBe(at('file'));
});

it('changes nothing when the save is refused, and can be tried again', async () => {
  const { row, saved, done } = await edit();
  fireEvent.click(await screen.findByLabelText('quick'));
  await screen.findByRole('checkbox', { name: 'quick', checked: true });
  saved.mockImplementationOnce(async () => {
    expect(row.get(at('tags'))).toEqual([at('quick')]);
    throw new Error('refused');
  });

  fireEvent.click(screen.getByText('Save'));
  await screen.findByText(/refused/);
  expect(row.get(at('tags'))).toBeUndefined();
  expect(done.saved).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(done.saved).toHaveBeenCalled());
  expect(row.get(at('tags'))).toEqual([at('quick')]);
});

it('is not saved by who may not change the row', async () => {
  const { row, saved, done } = await edit([]);
  fireEvent.click(await screen.findByLabelText('quick'));
  fireEvent.click(screen.getByText('Save'));

  await waitFor(() => expect(screen.getByText(/No write right/)).toBeTruthy());
  expect(row.get(at('tags'))).toBeUndefined();
  expect(saved).not.toHaveBeenCalled();
  expect(done.saved).not.toHaveBeenCalled();
});
