// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../../resource-ui/test/providers';
import { buildTheme } from '../styling';

const SECRET = 'the-new-key';
const state = vi.hoisted(() => ({ canWrite: true, hasServer: true }));
const createKey = vi.hoisted(() => vi.fn());

vi.mock('@tomic/react', async original => ({
  ...(await original<object>()),
  useStore: () => ({
    driveOfSubject: () => 'atomic:drive',
    serverForSubject: () => 'https://example.com',
  }),
  useResource: () => ({ loading: false }),
  useCanWrite: () => state.canWrite,
  useTitle: () => ['Ontologies'],
}));
vi.mock('../helpers/createKey', () => ({
  createKey,
  placeHasServer: () => state.hasServer,
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ drive: 'atomic:drive' }),
}));
vi.mock('../hooks/usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive: 'atomic:home', loading: false }),
}));
vi.mock('./HostingHint', () => ({ HostingHint: () => <span>hint</span> }));
vi.mock('react-hot-toast', () => {
  const toast = { success: vi.fn(), error: vi.fn() };

  return { default: toast, toast };
});
vi.mock('@tomic/resource-ui/components/forms/ResourceSelector/index', () => ({
  ResourceSelector: () => <span>selector</span>,
}));
vi.mock('@tomic/resource-ui/components/Dialog/index', async () => {
  const { useDialog } = await vi.importActual<
    typeof import('@tomic/ui/components/Dialog/useDialog')
  >('@tomic/ui/components/Dialog/useDialog');
  const { useEffect } = await import('react');
  const Part = ({ children }: React.PropsWithChildren) => <div>{children}</div>;

  return {
    useDialog,
    Dialog: ({
      show,
      onClose,
      onClosed,
      children,
    }: React.PropsWithChildren<{
      show: boolean;
      onClose: (success: boolean) => void;
      onClosed: () => void;
    }>) => {
      useEffect(() => {
        if (!show) onClosed();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [show]);

      return show ? (
        <div role='dialog'>
          <button onClick={() => onClose(false)}>close</button>
          {children}
        </div>
      ) : null;
    },
    DialogTitle: Part,
    DialogContent: Part,
    DialogActions: Part,
  };
});

const { default: toast } = await import('react-hot-toast');
const { CreateKeyDialog } = await import('./CreateKeyDialog');

const writeText = vi.fn();
const consoleSpies = ['log', 'info', 'warn', 'error'] as const;

beforeEach(() => {
  state.canWrite = true;
  state.hasServer = true;
  createKey.mockReset().mockResolvedValue({
    subject: 'atomic:agent:abcdefgh12345678',
    secret: SECRET,
    named: true,
  });
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  localStorage.clear();
  for (const method of consoleSpies) vi.spyOn(console, method);
});
afterEach(() => {
  // Wherever a test went, the secret is only on the screen.
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(
    SECRET,
  );
  expect(window.location.href).not.toContain(SECRET);

  for (const method of consoleSpies) {
    expect(JSON.stringify(vi.mocked(console[method]).mock.calls)).not.toContain(
      SECRET,
    );
  }

  cleanup();
  vi.restoreAllMocks();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

async function open(target: string | undefined = 'atomic:place') {
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <CreateKeyDialog target={target} />
    </ThemeProvider>,
  );
  await click('Create key');
}

/** The last button with this name: the dialog's, not the one that opened it. */
const button = (name: string) =>
  screen.getAllByRole<HTMLButtonElement>('button', { name }).at(-1)!;

async function click(name: string) {
  await act(async () => {
    fireEvent.click(button(name));
  });
}

async function submit() {
  fireEvent.change(screen.getByLabelText('Name'), {
    target: { value: ' GitHub Action ' },
  });
  await act(async () => {
    fireEvent.submit(screen.getByLabelText('Name').closest('form')!);
  });
}

it('needs a name, starts at read only and passes the chosen rights', async () => {
  await open();
  expect(button('Create key').disabled).toBe(true);
  expect(
    screen.getByRole<HTMLInputElement>('radio', { name: 'Read only' }).checked,
  ).toBe(true);

  fireEvent.click(screen.getByRole('radio', { name: 'Read and add' }));
  await submit();

  expect(createKey).toHaveBeenCalledWith(expect.anything(), {
    name: 'GitHub Action',
    target: 'atomic:place',
    level: 'append',
    home: 'atomic:home',
  });
  expect(screen.getByText(SECRET)).toBeTruthy();
  expect(screen.getByText(/only once/)).toBeTruthy();
  expect(screen.getByText('https://example.com')).toBeTruthy();
});

it('shows the reason and no secret when making the key failed', async () => {
  createKey.mockRejectedValue(new Error('The server said no'));
  await open();
  await submit();

  expect(screen.getByRole('alert').textContent).toBe('The server said no');
  expect(screen.queryByText(SECRET)).toBeNull();
  expect(screen.getByLabelText('Name')).toBeTruthy();
});

it('blocks a place no server hosts, before anything is made', async () => {
  state.hasServer = false;
  await open();
  expect(screen.getByText(/No server hosts this drive/)).toBeTruthy();
  await submit();

  expect(button('Create key').disabled).toBe(true);
  expect(createKey).not.toHaveBeenCalled();
});

it('blocks a place the person cannot edit', async () => {
  state.canWrite = false;
  await open();
  await submit();

  expect(screen.getByText(/a place you can edit/)).toBeTruthy();
  expect(createKey).not.toHaveBeenCalled();
});

it('cannot be closed while the key is being made', async () => {
  let finish = (_: unknown) => {};
  createKey.mockReturnValue(new Promise(resolve => (finish = resolve)));
  await open();
  await submit();
  await click('close');
  expect(screen.getByRole('dialog')).toBeTruthy();

  await act(async () => finish({ subject: 'a', secret: SECRET, named: true }));
  expect(screen.getByText(SECRET)).toBeTruthy();
});

it('closes at once after copying, and forgets the secret', async () => {
  await open();
  await submit();
  await act(async () => {
    fireEvent.click(screen.getAllByTitle('Copy to clipboard')[0]);
  });
  expect(writeText).toHaveBeenCalledWith(SECRET);

  await click('Done');
  expect(screen.queryByRole('dialog')).toBeNull();

  await click('Create key');
  expect(screen.queryByText(SECRET)).toBeNull();
  expect(screen.getByLabelText('Name')).toBeTruthy();
});

it('says when copying failed, selects the key, and asks before closing', async () => {
  writeText.mockRejectedValue(new Error('blocked'));
  await open();
  await submit();
  await act(async () => {
    fireEvent.click(screen.getAllByTitle('Copy to clipboard')[0]);
  });

  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledOnce();
  expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain(
    SECRET,
  );
  expect(window.getSelection()?.toString()).toContain(SECRET);

  // Not copied, so the first attempt asks.
  await click('Done');
  expect(screen.getByText('Close without copying?')).toBeTruthy();
  expect(screen.getByText(SECRET)).toBeTruthy();
  await click('Close');
  expect(screen.queryByText(SECRET)).toBeNull();
});
