// @vitest-environment jsdom
// @wc-ignore-file
import { createRequire } from 'node:module';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  Agent,
  core,
  enableLoro,
  JSCryptoProvider,
  LoroLoader,
  Resource,
  SaveQueuedError,
  Store,
} from '@tomic/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { DialogGlobalContextProvider } from '../../../../Dialog/DialogGlobalContextProvider';
import { buildTheme } from '../../../../../styling';
import { useCreateAndNavigate } from '../../../../../hooks/useCreateAndNavigate';
import { NewArticleDialog } from './NewArticleDialog';

const { store, navigate, toastError } = vi.hoisted(() => ({
  store: {
    newResource: vi.fn(),
    normalizeSubject: vi.fn((subject: string) => new URL(subject).href),
    notifyResourceManuallyCreated: vi.fn(),
    notifyError: vi.fn(),
  },
  navigate: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
vi.mock('@tanstack/react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useNavigate: () => navigate,
}));
vi.mock('react-hot-toast', () => ({ default: { error: toastError } }));

HTMLDialogElement.prototype.showModal = function () {
  this.setAttribute('open', '');
};

HTMLDialogElement.prototype.close = function () {
  this.removeAttribute('open');
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it.each([
  { parent: 'https://example.com/drive', legacy: true },
  { parent: 'atomic:drive', legacy: false, correctedTitle: '議事録' },
  { parent: 'did:ad:drive', legacy: false },
  { parent: 'https://example.com/did:ad:drive', legacy: false },
])(
  'retains the same article on a queued retry under $parent',
  async ({ parent, legacy, correctedTitle }) => {
    const close = vi.fn();
    const created = vi.fn();
    const title = legacy ? 'Meeting notes' : '会議';
    let reject!: (e: Error) => void;
    const save = vi
      .fn()
      .mockReturnValueOnce(
        new Promise((_, no) => {
          reject = no;
        }),
      )
      .mockRejectedValueOnce(new SaveQueuedError());
    const article = {
      subject: legacy ? parent + '/meeting-notes' : 'atomic:minted',
      save,
      get: vi.fn().mockReturnValue(title),
      set: vi.fn(),
    };
    store.newResource.mockResolvedValue(article);
    render(
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <DialogGlobalContextProvider>
          <NewArticleDialog
            parent={parent}
            onClose={close}
            onCreated={created}
          />
        </DialogGlobalContextProvider>
      </ThemeProvider>,
    );
    const input = screen.getByRole('textbox', {
      name: /title/i,
    }) as HTMLInputElement;
    const form = input.form!;
    const create = screen.getByRole('button', { name: 'Create' });

    expect(
      Boolean(screen.queryByText(/Title is used to construct the subject/)),
    ).toBe(legacy);
    fireEvent.change(input, { target: { value: legacy ? '---' : '  ' } });
    fireEvent.submit(form);
    expect(store.newResource).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: title } });
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(close).not.toHaveBeenCalled();
    expect(input.closest('dialog')?.open).toBe(true);
    expect(create.getAttribute('aria-busy')).toBe('true');
    expect(input.disabled).toBe(true);
    act(() => {
      fireEvent.click(create);
      fireEvent.submit(form);
    });
    expect(store.newResource).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
    const error = new Error('Storage unavailable');
    await act(async () => reject(error));
    expect((await screen.findByRole('alert')).textContent).toContain(
      error.message,
    );
    expect(input.value).toBe(title);
    const options = store.newResource.mock.calls[0][0];
    expect(options.parent).toBe(parent);
    expect(options.subject).toBe(
      legacy ? parent + '/meeting-notes' : undefined,
    );
    expect(store.notifyError).toHaveBeenCalledWith(error);
    expect(toastError).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    if (correctedTitle)
      fireEvent.change(input, { target: { value: correctedTitle } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(store.newResource).toHaveBeenCalledTimes(1);

    if (correctedTitle) {
      expect(article.set).toHaveBeenCalledWith(
        core.properties.name,
        correctedTitle,
      );
    } else {
      expect(article.set).not.toHaveBeenCalled();
    }

    expect(save).toHaveBeenCalledTimes(2);
    expect(created).toHaveBeenCalledExactlyOnceWith(article);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(store.notifyResourceManuallyCreated).toHaveBeenCalledExactlyOnceWith(
      article,
    );
  },
);

it('preserves save error reporting for callers using the default creation flow', async () => {
  const failure = new Error('Save failed');
  const article = {
    subject: 'https://example.com/article',
    save: vi.fn().mockRejectedValue(failure),
  };
  store.newResource.mockResolvedValue(article);
  const { result } = renderHook(() => useCreateAndNavigate());
  await expect(result.current('class', {}, {})).resolves.toBe(article);
  expect(store.notifyError).toHaveBeenCalledWith(failure);
  expect(toastError).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
});

it('reports a navigation failure after saving without asking the form to create again', async () => {
  const article = {
    subject: 'https://example.com/article',
    save: vi.fn().mockResolvedValue(undefined),
  };
  const error = new Error('Navigation failed');
  store.newResource.mockResolvedValue(article);
  navigate.mockRejectedValueOnce(error);
  const { result } = renderHook(() => useCreateAndNavigate());
  await expect(
    result.current('class', {}, { throwOnSaveError: true }),
  ).resolves.toBe(article);
  expect(article.save).toHaveBeenCalledTimes(1);
  expect(store.notifyError).toHaveBeenCalledWith(error);
  expect(toastError).toHaveBeenCalledTimes(1);
});

it.each([
  {
    parent: 'https://EXAMPLE.com/drive',
    correctedTitle: 'Corrected notes',
    subject: 'https://example.com/drive/corrected-notes',
    allocations: 2,
  },
  {
    parent: 'https://EXAMPLE.com/drive',
    correctedTitle: 'Meeting Notes!',
    subject: 'https://example.com/drive/meeting-notes',
    allocations: 1,
  },
  {
    parent: 'https://EXAMPLE.com/drive/',
    correctedTitle: 'Corrected notes',
    subject: 'https://example.com/drive/corrected-notes',
    allocations: 2,
  },
  {
    parent: 'https://EXAMPLE.com/drive/?view=children#selected',
    correctedTitle: 'Corrected notes',
    subject: 'https://example.com/drive/corrected-notes',
    allocations: 2,
  },
  {
    parent: 'atomic:drive',
    correctedTitle: '議事録',
    subject: undefined,
    allocations: 1,
  },
])(
  'retries "$correctedTitle" under $parent with the matching resource identity',
  async ({ parent, correctedTitle, subject, allocations }) => {
    // Real SDK resources exercise canonical HTTP subjects and minted identifiers.
    // Only the save boundary is rejected; this is not a durability test.
    vi.spyOn(LoroLoader, 'importModule').mockResolvedValue(
      createRequire(import.meta.url)('loro-crdt'),
    );
    await enableLoro();
    const keys = await Agent.generateKeyPair();
    const sdk = new Store({
      agent: new Agent(
        new JSCryptoProvider(keys.privateKey),
        'atomic:agent:' + keys.publicKey,
      ),
      inMemory: true,
    });
    store.newResource.mockImplementation(options => sdk.newResource(options));
    store.normalizeSubject.mockImplementation(value =>
      sdk.normalizeSubject(value),
    );
    const save = vi
      .spyOn(Resource.prototype, 'save')
      .mockRejectedValueOnce(new Error('Storage unavailable'))
      .mockResolvedValue('persisted');
    const created = vi.fn();
    render(
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <DialogGlobalContextProvider>
          <NewArticleDialog
            parent={parent}
            onClose={vi.fn()}
            onCreated={created}
          />
        </DialogGlobalContextProvider>
      </ThemeProvider>,
    );
    const input = screen.getByRole('textbox', { name: /title/i });
    fireEvent.change(input, { target: { value: 'Meeting notes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Storage unavailable',
    );
    const original: Resource = await store.newResource.mock.results[0].value;
    fireEvent.change(input, { target: { value: correctedTitle } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(created).toHaveBeenCalledOnce());
    const article: Resource = created.mock.calls[0][0];
    expect(article.subject).toBe(subject ?? original.subject);
    expect(article.get(core.properties.name)).toBe(correctedTitle);
    expect(article.get(core.properties.parent)).toBe(
      sdk.normalizeSubject(parent),
    );
    expect(store.newResource).toHaveBeenCalledTimes(allocations);
    expect(save).toHaveBeenCalledTimes(2);
    expect(article === original).toBe(allocations === 1);
  },
);
