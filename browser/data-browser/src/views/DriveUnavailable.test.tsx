// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import {
  AtomicError,
  ErrorType,
  NativeClientDb,
  NOT_AVAILABLE_LOCALLY_MESSAGE,
  NOT_AVAILABLE_SERVER_UNREACHABLE_MESSAGE,
} from '@tomic/react';
import { buildTheme } from '../styling';
import { RETRY_DELAYS_MS } from '../hooks/useKeepRetrying';
import { DriveUnavailable } from './DriveUnavailable';

const store = vi.hoisted(() => ({
  isUnhostedSubject: vi.fn(() => true),
  fetchResourceFromServer: vi.fn(),
  getAgent: vi.fn(() => ({ subject: 'did:ad:agent:x' })),
  getServerUrl: () => 'https://node.example',
  getDrive: () => 'atomic:open-drive',
  getClientDb: vi.fn((): unknown => undefined),
  on: vi.fn((_event: string, listener: (connected: boolean) => void) => {
    connection.listener = listener;

    return () => (connection.listener = undefined);
  }),
}));
const connection = vi.hoisted(() => ({
  listener: undefined as ((connected: boolean) => void) | undefined,
}));
const vaultState = vi.hoisted(() => ({
  current: {
    status: { state: 'unavailable' },
    busy: false,
    error: null,
    restoreProgress: null,
    restore: vi.fn(),
  } as Record<string, unknown>,
}));

const timer = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('../components/MyTasks/TaskTimerControl', () => ({
  useTaskTimer: () => timer.current,
}));
vi.mock('../helpers/managed/useDriveVault', () => ({
  useDriveVault: () => vaultState.current,
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
const settings = vi.hoisted(() => ({ agent: undefined as unknown }));

vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: settings.agent, setDrive: vi.fn() }),
}));
vi.mock('../hooks/useSavedDrives', () => ({
  useSavedDrives: () => [[], vi.fn(), vi.fn()],
}));
vi.mock('../hooks/useDriveHistory', () => ({
  useDriveHistory: () => [[], vi.fn(), vi.fn()],
}));
vi.mock('../hooks/usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive: undefined }),
}));
vi.mock('../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));
vi.mock('../helpers/browserPeerSync', () => ({
  resumePeerLinks: vi.fn(),
}));

afterEach(() => {
  cleanup();
  settings.agent = undefined;
  vaultState.current = {
    ...vaultState.current,
    status: { state: 'unavailable' },
  };
  vi.useRealTimers();
  store.fetchResourceFromServer.mockReset();
});

const SUBJECT = 'atomic:unhosted-drive';

const page = (props: Partial<Parameters<typeof DriveUnavailable>[0]>) => (
  <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
    <DriveUnavailable
      subject={SUBJECT}
      error={new Error('not available locally')}
      drive
      {...props}
    />
  </ThemeProvider>
);

/** Renders and waits out the quick first retry. */
async function show(props: Parameters<typeof page>[0] = {}) {
  vi.useFakeTimers();
  store.fetchResourceFromServer.mockRejectedValue(new Error('Not found'));
  const view = render(page(props));
  await advance(300);

  return view;
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const asked = () => store.fetchResourceFromServer.mock.calls.length;

const notFound = new AtomicError(
  `Resource not found. DID Resource ${SUBJECT} not found locally`,
  ErrorType.NotFound,
);
const timedOut = new AtomicError(
  'Timed out waiting for the resource to load.',
  ErrorType.Transport,
);
const notHere = new AtomicError(
  NOT_AVAILABLE_LOCALLY_MESSAGE,
  ErrorType.Transport,
);

/**
 * Every fetch of something this device doesn't hold rejects. The page exists
 * to say exactly that, so neither the timer nor Retry may leak the rejection
 * (as an unhandled rejection, it reached Sentry every 10 s). Vitest fails the
 * run on an unhandled rejection, so these tests guard that.
 */
describe('retrying', () => {
  it('asks once more before it shows a verdict', async () => {
    vi.useFakeTimers();
    store.fetchResourceFromServer.mockRejectedValue(new Error('Not found'));
    render(page({ error: notFound, drive: false }));
    expect(screen.queryByRole('heading')).toBeNull();

    await advance(300);
    expect(asked()).toBe(1);
    expect(screen.getByRole('heading')).toBeTruthy();
  });

  it('shows the page while a first retry hangs', async () => {
    vi.useFakeTimers();
    store.fetchResourceFromServer.mockReturnValue(new Promise(() => undefined));
    render(page({ error: timedOut, drive: false }));

    await advance(3_000);
    expect(screen.getByRole('heading')).toBeTruthy();
  });

  it.each([
    ['not found', notFound],
    ['a timeout', timedOut],
    ['a busy local database', new Error('ClientDb sendToLeader timed out')],
  ])('repeats %s with growing gaps until it unmounts', async (_, error) => {
    const { unmount } = await show({ error, drive: false });

    for (const [i, gap] of [...RETRY_DELAYS_MS, 60_000].entries()) {
      await advance(gap - 1);
      expect(asked()).toBe(1 + i);
      await advance(1);
      expect(asked()).toBe(2 + i);
    }

    unmount();
    const before = asked();
    await advance(300_000);
    expect(asked()).toBe(before);
    expect(connection.listener).toBeUndefined();
  });

  it('asks at once when the server connects, and starts over', async () => {
    await show({ error: notFound, drive: false });
    await advance(2_000 + 5_000);
    expect(asked()).toBe(3);

    await act(async () => connection.listener?.(false));
    expect(asked()).toBe(3);
    await act(async () => connection.listener?.(true));
    expect(asked()).toBe(4);
    await advance(2_000);
    expect(asked()).toBe(5);
  });

  it('leaves a web address that is not found to the button', async () => {
    await show({
      subject: 'https://example.com/gone',
      error: new AtomicError('Gone', ErrorType.NotFound),
      drive: false,
    });
    await advance(300_000);
    expect(asked()).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(0);
    expect(asked()).toBe(1);
    expect(
      screen.getByRole('button', { name: 'Retry' }).hasAttribute('disabled'),
    ).toBe(false);
  });
});

describe('wording', () => {
  afterEach(() => {
    store.isUnhostedSubject.mockImplementation(() => true);
  });

  it.each([
    [notFound, 'This page could not be found'],
    [timedOut, 'The server did not answer'],
    [new Error('Boom'), 'This page could not be opened'],
  ])('keeps the id and the raw error out of the text', async (error, title) => {
    await show({ error, drive: false });

    expect(screen.getByRole('heading').textContent).toBe(title);
    const details = screen.getByRole('button', { name: 'Technical details' });
    expect(details.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(SUBJECT)).toBeNull();

    fireEvent.click(details);
    expect(screen.getByText(SUBJECT)).toBeTruthy();
    expect(screen.getByText(error.message)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Use proxy' })).toBeNull();
  });

  it('only blames the server when a request to it failed', async () => {
    store.isUnhostedSubject.mockImplementation(() => false);
    await show({ error: notHere });
    expect(screen.queryByText(/can't reach/)).toBeNull();
    cleanup();

    await show({
      error: new AtomicError(
        NOT_AVAILABLE_SERVER_UNREACHABLE_MESSAGE,
        ErrorType.Transport,
      ),
    });
    expect(screen.getByText(/can't reach the drive's server/)).toBeTruthy();
  });

  it('never says a private drive is not on this device', async () => {
    await show({ error: notHere, vault: true });

    expect(screen.queryByText(/isn't on this device/)).toBeNull();
    expect(
      screen.getByRole('heading', {
        name: "This item hasn't reached this device yet",
      }),
    ).toBeTruthy();
  });
});

describe('in the app', () => {
  const calls: unknown[][] = [];

  const inApp = (answer: unknown) => {
    const db = new NativeClientDb({
      call: async (method, args) => {
        calls.push([method, ...args]);

        return answer;
      },
    });

    store.getClientDb.mockReturnValue(db);
  };

  afterEach(() => {
    store.getClientDb.mockReset();
    timer.current = undefined;
    calls.length = 0;
  });

  it.each([
    ['deleted', 'This page no longer exists', /deleted on this device/],
    ['notFound', 'This page could not be found', /server does not have it/],
    ['refused', 'This account does not have access', /ask its owner/],
    ['unreachable', 'The server did not answer', /keeps trying/],
    ['noServer', 'This page could not be found', /has no server/],
    [null, 'This page could not be found', /keeps looking/],
  ])('says what the app found out (%s)', async (answer, title, text) => {
    inApp(answer);
    await show({ error: notFound, drive: false });

    expect(screen.getByRole('heading').textContent).toBe(title);
    expect(screen.getByText(text)).toBeTruthy();
  });

  it('has the app look for the page before it reads it again', async () => {
    inApp('found');
    store.fetchResourceFromServer.mockImplementation(async () => {
      calls.push(['read']);
    });
    vi.useFakeTimers();
    render(page({ error: notFound, drive: false }));
    await advance(300);

    expect(calls).toEqual([
      ['fetchMissing', SUBJECT, 'atomic:open-drive'],
      ['read'],
    ]);
  });

  it('looks for a timed task in its own drive', async () => {
    inApp('notFound');
    timer.current = { task: SUBJECT, drive: 'atomic:far-drive' };
    await show({ error: notFound, drive: false });

    expect(calls).toEqual([['fetchMissing', SUBJECT, 'atomic:far-drive']]);
  });

  it('leaves a web address alone', async () => {
    inApp('notFound');
    await show({
      subject: 'https://example.com/page',
      error: timedOut,
      drive: false,
    });

    expect(calls).toEqual([]);
  });
});

describe('with a vault backup', () => {
  const backup = (over: Record<string, unknown> = {}) => {
    settings.agent = { subject: 'did:ad:agent:x' };
    vaultState.current = {
      status: {
        state: 'on',
        enrollment: {},
        details: { confirmed_objects: 3 },
      },
      busy: false,
      error: null,
      restoreProgress: null,
      restore: vi.fn(),
      ...over,
    };
  };

  it('retries a timed-out placeholder without starting a restore', async () => {
    backup();
    await show({ error: undefined });

    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(vaultState.current.restore).not.toHaveBeenCalled();
  });

  it('restores the open drive by itself', async () => {
    backup();
    await show({ error: notHere });
    expect(vaultState.current.restore).toHaveBeenCalledTimes(1);
  });

  it('offers, but does not start, the restore of another drive', async () => {
    backup();
    await show({ error: notFound, drive: false });

    expect(vaultState.current.restore).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole('button', { name: 'Restore from Cloud Vault' }),
    );
    expect(vaultState.current.restore).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'shows only the restore while it runs (open drive: %s)',
    async drive => {
      backup({ busy: true, restoreProgress: 0.62 });
      await show({ error: notFound, drive });

      expect(screen.getByRole('heading').textContent).toBe(
        'Bringing this drive to this device',
      );
      expect(screen.getByText('Restoring from Cloud Vault: 62%')).toBeTruthy();
      expect(screen.queryByTestId('drive-unavailable')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      // Half a drive must not open while the rest is still being written.
      await advance(300_000);
      expect(asked()).toBe(0);
    },
  );
});
