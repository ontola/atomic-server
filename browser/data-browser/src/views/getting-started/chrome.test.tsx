// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';

const env = vi.hoisted(() => ({
  opfs: true,
  native: false,
  unhosted: true,
  agent: undefined as { subject: string } | undefined,
  check: vi.fn(),
  open: vi.fn(),
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({}),
  hasOpfs: () => env.opfs,
}));
vi.mock('../../helpers/tauri', () => ({
  isRunningInTauri: () => env.native,
  getLocalServerOrigin: () => 'http://localhost:9883',
}));
vi.mock('../../helpers/startLocalIdentity', () => ({
  newIdentityIsUnhosted: () => env.unhosted,
}));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: env.agent }),
}));
vi.mock('../../helpers/onboardingStorage', async importOriginal => ({
  ...(await importOriginal<typeof import('../../helpers/onboardingStorage')>()),
  checkOnboardingStorage: env.check,
}));
vi.mock('../../helpers/openExternal', () => ({ openExternal: env.open }));
vi.mock('../../components/HostingHint', () => ({
  HostingHint: ({ reason }: { reason: string }) => (
    <small data-testid={`hosting-hint-${reason}`}>hint</small>
  ),
}));

const { Shell } = await import('./chrome');
const { DESKTOP_DOWNLOAD_URL } = await import('../../components/Logo');

beforeEach(() => {
  env.opfs = true;
  env.native = false;
  env.unhosted = true;
  env.agent = undefined;
  env.check.mockReset();
  env.open.mockReset();
});

afterEach(cleanup);

function renderShell(onSignIn?: () => void) {
  return render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <Shell onSignIn={onSignIn}>
        <p>Welcome content</p>
      </Shell>
    </ThemeProvider>,
  );
}

it('keeps the private-window advice when local storage fails to open', async () => {
  env.check.mockRejectedValue(new Error('Storage denied'));
  renderShell(vi.fn());

  expect(
    await screen.findByText('This browser could not open local storage'),
  ).toBeTruthy();
  expect(screen.getByText('Reload and try again')).toBeTruthy();
  expect(screen.queryByTestId('no-local-storage')).toBeNull();
});

it('shows the content once local storage opens', async () => {
  env.check.mockResolvedValue(undefined);
  renderShell();

  expect(await screen.findByText('Welcome content')).toBeTruthy();
});

it('opens a screen that keeps nothing here while another tab holds the database', () => {
  env.check.mockRejectedValue(new Error('NoModificationAllowedError'));
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <Shell skipStorageCheck>
        <p>Approve the app</p>
      </Shell>
    </ThemeProvider>,
  );

  expect(screen.getByText('Approve the app')).toBeTruthy();
  expect(env.check).not.toHaveBeenCalled();
});

it('says plainly that a browser without OPFS cannot keep a drive', () => {
  env.opfs = false;
  renderShell(vi.fn());

  expect(
    screen.getByText('This browser can’t store data on this device'),
  ).toBeTruthy();
  expect(screen.queryByText('Reload and try again')).toBeNull();
  expect(screen.queryByText('Welcome content')).toBeNull();
  expect(screen.getByTestId('hosting-hint-no-local-storage')).toBeTruthy();
  // Nothing to wait for: there is no local database in this browser.
  expect(env.check).not.toHaveBeenCalled();

  fireEvent.click(screen.getByText('Get the desktop app'));
  expect(env.open).toHaveBeenCalledWith(DESKTOP_DOWNLOAD_URL);
});

it('lets someone sign in to drives a server hosts', () => {
  env.opfs = false;
  const onSignIn = vi.fn();
  renderShell(onSignIn);

  fireEvent.click(screen.getByText('Sign in'));

  expect(onSignIn).toHaveBeenCalledOnce();
  expect(screen.getByText('Welcome content')).toBeTruthy();
});

it('offers no sign-in where the screen has none', () => {
  env.opfs = false;
  renderShell();

  expect(screen.queryByText('Sign in')).toBeNull();
});

it.each([
  ['where a server hosts every drive', { unhosted: false }],
  ['for someone already signed in', { agent: { subject: 'did:ad:agent:a' } }],
])('is a thin client without OPFS %s', (_name, overrides) => {
  env.opfs = false;
  Object.assign(env, overrides);
  renderShell(vi.fn());

  expect(screen.getByText('Welcome content')).toBeTruthy();
  expect(env.check).not.toHaveBeenCalled();
});

it('still waits for the desktop app’s node, which has no OPFS either', async () => {
  env.opfs = false;
  env.native = true;
  env.check.mockReturnValue(new Promise(() => undefined));
  renderShell(vi.fn());

  expect(await screen.findByText('Checking local storage…')).toBeTruthy();
  expect(env.check).toHaveBeenCalledWith({}, 'http://localhost:9883');
  expect(screen.queryByTestId('no-local-storage')).toBeNull();
});
