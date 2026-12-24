// @vitest-environment jsdom
// @wc-ignore-file
import { createRequire } from 'node:module';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  Agent,
  core,
  dataBrowser,
  server,
  enableLoro,
  JSCryptoProvider,
  LoroLoader,
  Resource,
  Store,
  StoreContext,
} from '@tomic/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { DialogGlobalContextProvider } from '../../../../Dialog/DialogGlobalContextProvider';
import { buildTheme } from '../../../../../styling';
import { NewTableDialog } from './NewTableDialog';

const settings = vi.hoisted(() => ({
  drive: '',
  viewTransitionsEnabled: false,
}));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('../../../../../helpers/AppSettings', () => ({
  useSettings: () => settings,
}));
vi.mock('@tanstack/react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useNavigate: () => navigate,
}));

HTMLDialogElement.prototype.showModal = function () {
  this.setAttribute('open', '');
};

HTMLDialogElement.prototype.close = function () {
  this.removeAttribute('open');
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  navigate.mockClear();
});

it.each(['table', 'ontology'])(
  'retries a rejected %s save without repeating a completed creation',
  async failure => {
    // jsdom has no HTTP server to serve the browser WASM binary.
    vi.spyOn(LoroLoader, 'importModule').mockResolvedValue(
      createRequire(import.meta.url)('loro-crdt'),
    );
    await enableLoro();
    const keys = await Agent.generateKeyPair();
    const agent = new Agent(
      new JSCryptoProvider(keys.privateKey),
      'atomic:agent:' + keys.publicKey,
    );
    const store = new Store({ agent, inMemory: true });
    const drive = await store.createDrive('Table retry', { unhosted: true });
    store.setDrive(drive.subject);
    settings.drive = drive.subject;
    vi.spyOn(store, 'notifyError').mockImplementation(() => undefined);

    const save = Resource.prototype.save;
    const attempts: string[] = [];
    const rowClasses = new Set<string>();
    const ontologySubject = drive.get(server.properties.defaultOntology);
    let injected = false;
    vi.spyOn(Resource.prototype, 'save').mockImplementation(async function (
      this: Resource,
      ...args
    ) {
      if (this.hasClasses(dataBrowser.classes.table)) {
        attempts.push(this.subject);
      }

      const shouldFail =
        failure === 'ontology'
          ? this.subject === ontologySubject
          : this.hasClasses(dataBrowser.classes.table);

      if (!injected && shouldFail) {
        injected = true;
        throw new Error('Rejected save');
      }

      const result = await save.apply(this, args);
      if (this.hasClasses(core.classes.class)) rowClasses.add(this.subject);

      return result;
    });

    const onCreated = vi.fn();
    const close = vi.fn();
    render(
      <StoreContext.Provider value={store}>
        <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
          <DialogGlobalContextProvider>
            <NewTableDialog
              parent={drive.subject}
              initialTemplateId='blank'
              onCreated={onCreated}
              onClose={close}
            />
          </DialogGlobalContextProvider>
        </ThemeProvider>
      </StoreContext.Provider>,
    );

    const name = await screen.findByPlaceholderText('New Table');
    const rowName = await screen.findByPlaceholderText('Row');
    fireEvent.change(name, { target: { value: 'Employees' } });
    const button = screen.getByRole('button', { name: 'Create' });
    fireEvent.click(button);

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Rejected save',
    );
    expect(close).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(rowClasses.size).toBe(1);

    // The user can correct the draft in place without minting another class.
    fireEvent.change(name, { target: { value: 'Staff members' } });
    fireEvent.change(rowName, { target: { value: 'Staff member' } });
    fireEvent.click(button);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(onCreated).toHaveBeenCalledOnce();
    const table: Resource = onCreated.mock.calls[0][0];
    const [classSubject] = rowClasses;
    expect(table.get(core.properties.classtype)).toBe(classSubject);
    expect(table.get(core.properties.name)).toBe('Staff members');
    expect(
      (await store.getResource(classSubject)).get(core.properties.name),
    ).toBe('Staff member');
    expect(rowClasses.size).toBe(1);
    expect(attempts).toEqual(
      failure === 'table' ? [table.subject, table.subject] : [table.subject],
    );
    const ontology = await store.getResource(String(ontologySubject));
    expect(ontology.get(core.properties.classes)).toEqual([classSubject]);
    expect(navigate).toHaveBeenCalledOnce();
  },
);

it('keeps what a template calls its rows when the table is renamed (#1974)', async () => {
  const store = new Store({ connect: false });
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <DialogGlobalContextProvider>
          <NewTableDialog
            parent='https://example.com/drive'
            initialTemplateId='expenses'
            onClose={() => undefined}
          />
        </DialogGlobalContextProvider>
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  const name = await screen.findByPlaceholderText('New Table');
  const rowName = screen.getByPlaceholderText<HTMLInputElement>('Row');
  expect(rowName.value).toBe('Expense');

  fireEvent.change(name, { target: { value: 'Chemistry project budget' } });
  expect(rowName.value).toBe('Expense');

  // A blank table has no name for its rows, so there it follows the table's.
  fireEvent.click(screen.getByRole('button', { name: 'Change template' }));
  fireEvent.click(screen.getByRole('button', { name: /^Blank/ }));
  fireEvent.change(name, { target: { value: 'Employees' } });
  expect(rowName.value).toBe('Employee');

  // A template picked after typing a name still brings its own.
  fireEvent.click(screen.getByRole('button', { name: /^Expenses/ }));
  expect(rowName.value).toBe('Expense');
});
