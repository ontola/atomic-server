// @vitest-environment jsdom
// @wc-ignore-file
import type { PropsWithChildren } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LinkedSessionError } from '../helpers/managed/sendIdentity';
import {
  PasskeyPromptEndedError,
  promptForPasskey,
} from '../helpers/passkeyPrompt';
import { buildTheme, ThemeProvider } from '../../../resource-ui/test/providers';

const CODE = 'K3F9-2XQP';
const describeLink = vi.hoisted(() => vi.fn());
const sendIdentity = vi.hoisted(() => vi.fn());
const getBackup = vi.hoisted(() => vi.fn());
const unlockForSend = vi.hoisted(() => vi.fn());
const tryAutoUnlock = vi.hoisted(() => vi.fn());
const unlockBackup = vi.hoisted(() => vi.fn());
const unlockMethods = vi.hoisted(() => vi.fn());

vi.mock('@tomic/react', () => ({
  useStore: () => ({ getAgent: () => undefined }),
}));
vi.mock('./RootRoutes', () => ({ appRoute: {} }));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ baseURL: 'http://localhost' }),
}));
vi.mock('../hooks/useSignOut', () => ({ useSignOut: () => vi.fn() }));
vi.mock('../helpers/managedServer', () => ({
  fetchManagedInfo: () => new Promise(() => {}),
}));
vi.mock('../helpers/managed/session', () => ({
  accountAddress: (account: { email: string }) => account.email,
  getManagedAccountOrNull: () => Promise.resolve({ email: 'a@example.com' }),
}));
const accountServiceUrl = vi.hoisted(() => vi.fn<() => string | null>());
vi.mock('../helpers/managed/cloudSync', () => ({
  getAccountServiceUrl: accountServiceUrl,
}));
const holdsCookie = vi.hoisted(() => ({ value: true }));
vi.mock('../helpers/managed/deviceLink', () => ({
  canHoldProviderCookie: () => holdsCookie.value,
}));
const FreshSignInRequiredError = vi.hoisted(() => class extends Error {});
vi.mock('../helpers/managed/recovery', () => ({
  FreshSignInRequiredError,
  getUnlockableRecoverySecret: getBackup,
  tryAutoUnlock,
  unlockBackup,
  unlockMethods,
}));
vi.mock('../helpers/managed/sendIdentity', async importOriginal => ({
  ...(await importOriginal<typeof import('../helpers/managed/sendIdentity')>()),
  describeLink,
  sendIdentity,
  unlockForSend,
}));
vi.mock('../views/getting-started/AccountSignInPanel', () => ({
  AccountSignInPanel: () => null,
  AccountSignInViaBrowser: ({ portalUrl }: { portalUrl: string }) => (
    <button>browser sign-in at {portalUrl}</button>
  ),
}));
vi.mock('../views/getting-started/chrome', () => ({
  ErrorText: ({ children }: PropsWithChildren) => (
    <p role='alert'>{children}</p>
  ),
  Subtitle: ({ children }: PropsWithChildren) => <p>{children}</p>,
  Title: ({ children }: PropsWithChildren) => <h2>{children}</h2>,
  PillButton: (props: PropsWithChildren<{ onClick?: () => void }>) => (
    <button onClick={props.onClick}>{props.children}</button>
  ),
  ButtonStack: 'div',
  Page: 'div',
  Shell: ({ children }: PropsWithChildren) => <main>{children}</main>,
}));
vi.mock('../hooks/useSignOutGuard', () => ({
  useSignOutGuard: () => ({ guard: vi.fn(), checking: false, dialog: null }),
}));
vi.mock('../components/UnlockBackupForm', () => ({
  UnlockBackupForm: ({
    onUnlock,
    inputLabel,
    error,
    reason,
  }: {
    reason?: string;
    error?: string;
    onUnlock: (method: string, input?: string) => void;
    inputLabel?: string;
  }) => (
    <>
      <span>{inputLabel}</span>
      <span>{error}</span>
      <span>{reason}</span>
      <button onClick={() => onUnlock('code', 'k3f9 2xqp')}>type code</button>
      <button onClick={() => onUnlock('code', 'AAAA-BBBB')}>type wrong</button>
      <button onClick={() => onUnlock('passkey')}>use passkey</button>
    </>
  ),
}));

const { SendIdentityRoute } = await import('./SendIdentityRoute');

const link = (requestedOrigin: string | null) => ({
  deviceName: 'Pixel 9',
  alreadyApproved: false,
  appKey: 'key',
  requestedOrigin,
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  for (const mock of [
    describeLink,
    sendIdentity,
    getBackup,
    unlockForSend,
    tryAutoUnlock,
    unlockBackup,
    unlockMethods,
  ]) {
    mock.mockReset();
  }

  getBackup.mockResolvedValue({ id: 'backup' });

  holdsCookie.value = true;
  accountServiceUrl.mockReset();
  accountServiceUrl.mockReturnValue(null);
  sendIdentity.mockResolvedValue(undefined);
  unlockMethods.mockReturnValue([]);
  vi.spyOn(SendIdentityRoute, 'useSearch').mockReturnValue({
    code: CODE,
  } as never);
});

async function open() {
  const Page = SendIdentityRoute.options.component!;
  render(
    <ThemeProvider theme={buildTheme()}>
      <Page />
    </ThemeProvider>,
  );

  return screen.findByRole('button', { name: 'Sign in to Pixel 9' });
}

it('says which site asks, and what confirming gives away', async () => {
  describeLink.mockResolvedValue(link('https://notes.example'));
  await open();

  expect(document.body.textContent).toContain(
    'The request comes from https://notes.example.',
  );
  expect(document.body.textContent).toContain(
    'gives that device the secret key of this account',
  );
  // The code is typed from the device, never read off this page.
  expect(document.body.textContent).not.toContain(CODE);
});

it('does not say there is no backup when it could not look', async () => {
  describeLink.mockResolvedValue(link(null));
  getBackup.mockRejectedValue(new Error('Too many requests'));
  fireEvent.click(await open());

  expect((await screen.findByRole('alert')).textContent).toBe(
    'Too many requests',
  );
  expect(document.body.textContent).not.toContain('no backup');
});

it('says so when the requester did not name a site', async () => {
  describeLink.mockResolvedValue(link(null));
  await open();

  expect(document.body.textContent).toContain(
    'The request comes from an app that did not say where it runs.',
  );
});

it('never opens the backup with the account alone on the first press', async () => {
  describeLink.mockResolvedValue(link(null));
  tryAutoUnlock.mockResolvedValue({ secret: 'from-passkey' });
  fireEvent.click(await open());

  await waitFor(() => expect(sendIdentity).toHaveBeenCalled());
  expect(tryAutoUnlock).toHaveBeenCalledTimes(1);
  expect(tryAutoUnlock.mock.calls[0][2]).toEqual({ assisted: false });
  expect(unlockBackup).not.toHaveBeenCalled();
});

it('asks for the code on the device when the backup has no other way in', async () => {
  describeLink.mockResolvedValue(link(null));
  tryAutoUnlock.mockResolvedValue({ methods: ['secret'] });
  unlockMethods.mockReturnValue(['assisted']);
  unlockBackup.mockResolvedValue('from-account');
  fireEvent.click(await open());

  await screen.findByText('Code from your device');
  expect(sendIdentity).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('type wrong'));
  await screen.findByText('That is not the code your device shows.');
  expect(unlockBackup).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('type code'));
  await waitFor(() => expect(sendIdentity).toHaveBeenCalled());
  expect(unlockBackup).toHaveBeenCalledWith({ id: 'backup' }, 'assisted');
  expect(sendIdentity.mock.calls[0][3]).toBe('from-account');
});

it('asks for a new sign-in when the account session is too old to unlock with', async () => {
  describeLink.mockResolvedValue(link(null));
  tryAutoUnlock.mockResolvedValue({ methods: ['secret'] });
  unlockMethods.mockReturnValue(['assisted']);
  unlockBackup.mockRejectedValue(new FreshSignInRequiredError());
  fireEvent.click(await open());

  fireEvent.click(await screen.findByText('type code'));

  await screen.findByText(/Sign\s+in again to continue on your other device/);
  expect(unlockBackup).toHaveBeenCalledTimes(1);
  expect(sendIdentity).not.toHaveBeenCalled();
});

it('signs in through the system browser where the app cannot hold the cookie', async () => {
  holdsCookie.value = false;
  accountServiceUrl.mockReturnValue('https://account.example');
  describeLink.mockResolvedValue(link(null));
  tryAutoUnlock.mockResolvedValue({ methods: ['secret'] });
  unlockMethods.mockReturnValue(['assisted']);
  unlockBackup.mockRejectedValue(new FreshSignInRequiredError());
  fireEvent.click(await open());

  fireEvent.click(await screen.findByText('type code'));

  expect(
    await screen.findByText('browser sign-in at https://account.example'),
  ).toBeTruthy();
});

it('does not take the device code when a passkey or recovery code exists', async () => {
  describeLink.mockResolvedValue(link(null));
  tryAutoUnlock.mockResolvedValue({ methods: ['passkey', 'code', 'secret'] });
  unlockMethods.mockReturnValue(['assisted', 'passkey', 'code']);
  unlockForSend.mockRejectedValue(new Error('Wrong recovery code'));
  fireEvent.click(await open());

  fireEvent.click(await screen.findByText('type code'));
  await waitFor(() => expect(unlockForSend).toHaveBeenCalled());
  expect(unlockBackup).not.toHaveBeenCalled();
  expect(sendIdentity).not.toHaveBeenCalled();
});

it('points to a browser signed in at the account service when this session may not', async () => {
  accountServiceUrl.mockReturnValue('https://account.example');
  describeLink.mockRejectedValue(new LinkedSessionError());
  const Page = SendIdentityRoute.options.component!;
  render(
    <ThemeProvider theme={buildTheme()}>
      <Page />
    </ThemeProvider>,
  );

  const anchor = await screen.findByRole('link', {
    name: 'Open in your browser',
  });

  expect(anchor.getAttribute('href')).toBe(
    `https://account.example/link?code=${CODE}`,
  );
  expect(screen.getByRole('alert').textContent).toContain(
    'in a browser where you are signed in',
  );
});

it('shows no browser link for any other failure', async () => {
  accountServiceUrl.mockReturnValue('https://account.example');
  describeLink.mockRejectedValue(new Error('Could not look up that code.'));
  const Page = SendIdentityRoute.options.component!;
  render(
    <ThemeProvider theme={buildTheme()}>
      <Page />
    </ThemeProvider>,
  );

  await screen.findByRole('alert');
  expect(screen.queryByRole('link')).toBeNull();
});

it('offers a way out of a passkey prompt that never shows, to the other ways in', async () => {
  vi.stubGlobal('navigator', {
    credentials: { get: () => new Promise(() => {}) },
  });
  describeLink.mockResolvedValue(link(null));
  tryAutoUnlock.mockImplementation(async () => {
    try {
      await promptForPasskey('get', {});
    } catch (error) {
      return {
        methods: ['passkey', 'code', 'secret'],
        reason: (error as Error).message,
      };
    }
  });
  const send = await open();
  vi.useFakeTimers();
  await act(async () => fireEvent.click(send));

  await act(() => vi.advanceTimersByTimeAsync(4_999));
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(document.body.textContent).toContain('No passkey prompt showing?');

  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' })),
  );

  expect(document.body.textContent).toContain(
    'Your browser never showed the passkey prompt.',
  );
  expect(screen.getByText('type code')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  // Giving up on the passkey hands nothing over by itself.
  expect(sendIdentity).not.toHaveBeenCalled();
  expect(unlockBackup).not.toHaveBeenCalled();
});

/** Press Send with a backup whose automatic passkey try did not open it. */
async function openUnlockForm(
  methods: string[],
  { passkeyEnded, assisted }: { passkeyEnded?: boolean; assisted: boolean },
) {
  describeLink.mockResolvedValue(link(null));
  tryAutoUnlock.mockResolvedValue({
    methods: [...methods, 'secret'],
    passkeyEnded,
  });
  unlockMethods.mockReturnValue(assisted ? ['assisted', ...methods] : methods);
  unlockBackup.mockResolvedValue('from-account');
  fireEvent.click(await open());
  await screen.findByText('type code');
}

const expectSentByAccount = async () => {
  await waitFor(() => expect(sendIdentity).toHaveBeenCalled());
  expect(unlockBackup).toHaveBeenCalledWith({ id: 'backup' }, 'assisted');
  expect(sendIdentity.mock.calls[0][3]).toBe('from-account');
};

it('takes the device code once the passkey prompt ended, and no other', async () => {
  await openUnlockForm(['passkey'], { passkeyEnded: true, assisted: true });
  screen.getByText('Code from your device');
  expect(unlockBackup).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('type wrong'));
  await screen.findByText('That is not the code your device shows.');
  expect(unlockBackup).not.toHaveBeenCalled();
  expect(unlockForSend).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('type code'));
  await expectSentByAccount();
});

it('takes the device code or the recovery code when the backup has one', async () => {
  await openUnlockForm(['passkey', 'code'], {
    passkeyEnded: true,
    assisted: true,
  });
  screen.getByText('Code or secret');
  unlockForSend.mockRejectedValueOnce(new Error('Wrong recovery code'));

  fireEvent.click(screen.getByText('type wrong'));
  await screen.findByText('Wrong recovery code');
  expect(unlockBackup).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('type code'));
  await expectSentByAccount();
});

it('still opens with the recovery code after the passkey prompt ended', async () => {
  await openUnlockForm(['passkey', 'code'], {
    passkeyEnded: true,
    assisted: true,
  });
  screen.getByText('Code or secret');
  unlockForSend.mockResolvedValue('from-code');

  // Not the device's code, so it is tried as the recovery code.
  fireEvent.click(screen.getByText('type wrong'));
  await waitFor(() => expect(sendIdentity).toHaveBeenCalled());
  expect(unlockForSend.mock.calls[0].slice(1, 3)).toEqual([
    'code',
    'AAAA-BBBB',
  ]);
  expect(sendIdentity.mock.calls[0][3]).toBe('from-code');
  expect(unlockBackup).not.toHaveBeenCalled();
});

it.each([
  ['the prompt was dismissed', { assisted: true }],
  [
    'the account cannot open the backup',
    { passkeyEnded: true, assisted: false },
  ],
])('does not take the device code when %s', async (_, outcome) => {
  await openUnlockForm(['passkey'], outcome);
  unlockForSend.mockRejectedValue(new Error('No recovery code'));
  expect(screen.queryByText('Code from your device')).toBeNull();

  fireEvent.click(screen.getByText('type code'));
  await screen.findByText('No recovery code');
  expect(unlockBackup).not.toHaveBeenCalled();
  expect(sendIdentity).not.toHaveBeenCalled();
});

it('takes the device code once a prompt from the unlock form ended', async () => {
  await openUnlockForm(['passkey'], { assisted: true });

  // Dismissing a real prompt does not open the route.
  unlockForSend.mockRejectedValueOnce(
    Object.assign(new Error('Dismissed'), { name: 'NotAllowedError' }),
  );
  fireEvent.click(screen.getByText('use passkey'));
  await screen.findByText('Dismissed');
  expect(screen.queryByText('Code from your device')).toBeNull();

  unlockForSend.mockRejectedValueOnce(new PasskeyPromptEndedError());
  fireEvent.click(screen.getByText('use passkey'));
  await screen.findByText('Code from your device');
  screen.getByText(/never showed the passkey prompt/);
  expect(unlockBackup).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('type code'));
  await expectSentByAccount();
});

it('keeps the device code out when a prompt from the unlock form ended without the account', async () => {
  await openUnlockForm(['passkey'], { assisted: false });
  unlockForSend.mockRejectedValue(new PasskeyPromptEndedError());

  fireEvent.click(screen.getByText('use passkey'));
  await screen.findByText(/never showed the passkey prompt/);
  expect(screen.queryByText('Code from your device')).toBeNull();

  fireEvent.click(screen.getByText('type code'));
  await waitFor(() => expect(unlockForSend).toHaveBeenCalledTimes(2));
  expect(unlockBackup).not.toHaveBeenCalled();
  expect(sendIdentity).not.toHaveBeenCalled();
});
