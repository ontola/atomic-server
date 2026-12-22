// @vitest-environment jsdom
// @wc-ignore-file
import type { PropsWithChildren } from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LinkedSessionError } from '../helpers/managed/sendIdentity';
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
vi.mock('../helpers/managed/deviceLink', () => ({
  canHoldProviderCookie: () => true,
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
  AccountSignInViaBrowser: () => null,
}));
vi.mock('../views/getting-started/chrome', () => ({
  CardError: ({ children }: PropsWithChildren) => (
    <p role='alert'>{children}</p>
  ),
  CardSubtitle: ({ children }: PropsWithChildren) => <p>{children}</p>,
  CardTitle: ({ children }: PropsWithChildren) => <h2>{children}</h2>,
  CtaButton: (props: PropsWithChildren<{ onClick?: () => void }>) => (
    <button onClick={props.onClick}>{props.children}</button>
  ),
  OnboardingCard: 'div',
  OnboardingWrap: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Shell: ({ children }: PropsWithChildren) => <main>{children}</main>,
}));
vi.mock('../components/UnlockBackupForm', () => ({
  UnlockBackupForm: ({
    onUnlock,
    inputLabel,
    error,
  }: {
    error?: string;
    onUnlock: (method: string, input?: string) => void;
    inputLabel?: string;
  }) => (
    <>
      <span>{inputLabel}</span>
      <span>{error}</span>
      <button onClick={() => onUnlock('code', 'k3f9 2xqp')}>type code</button>
      <button onClick={() => onUnlock('code', 'AAAA-BBBB')}>type wrong</button>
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

afterEach(cleanup);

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

  accountServiceUrl.mockReset();
  accountServiceUrl.mockReturnValue(null);
  sendIdentity.mockResolvedValue(undefined);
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
