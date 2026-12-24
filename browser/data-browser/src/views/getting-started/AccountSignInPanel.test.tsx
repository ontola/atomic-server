// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';

const state = vi.hoisted(() => ({
  providers: {
    google: true,
    apple: true,
    github: false,
    microsoft: false,
    assisted_recovery: false,
  },
  openExternal: vi.fn(async () => undefined),
  inTauri: false,
  requested: [] as (string | undefined)[],
  redeem: vi.fn(async (..._args: unknown[]) => true),
  account: null as null | { email: string; fresh_sign_in?: boolean },
  sendLink: vi.fn(async (..._args: unknown[]): Promise<string | null> => null),
}));

vi.mock('../../helpers/managed/session', async original => ({
  ...(await original<typeof import('../../helpers/managed/session')>()),
  getManagedAccount: async () => state.account,
  noteManagedSessionChanged: () => undefined,
}));

vi.mock('../../helpers/managed/accountProviders', async original => ({
  ...(await original<
    typeof import('../../helpers/managed/accountProviders')
  >()),
  sendAccountEmailLink: state.sendLink,
  getAccountProviders: async () => state.providers,
}));
vi.mock('../../helpers/managed/deviceLink', async original => ({
  parseAccountReturn: (
    await original<typeof import('../../helpers/managed/deviceLink')>()
  ).parseAccountReturn,
  approvalUrl: (portal: string, code: string) => `${portal}/link?code=${code}`,
  awaitDeviceLink: () => new Promise(() => undefined),
  newReturnVerifier: () => ({ verifier: 'V', challenge: 'C' }),
  redeemDeviceLink: state.redeem,
  requestDeviceLink: async (_p: string, _n?: string, challenge?: string) => {
    state.requested.push(challenge);

    return { user_code: 'ABCD-EFGH', device_code: 'DC' };
  },
}));
vi.mock('../../helpers/tauri', () => ({
  isRunningInTauri: () => state.inTauri,
}));
vi.mock('../../helpers/openExternal', () => ({
  openExternal: state.openExternal,
}));

import { Agent } from '@tomic/lib';
import { BotCheckRequiredError } from '../../helpers/managed/accountProviders';
import {
  AccountSignInPanel,
  AccountSignInViaBrowser,
} from './AccountSignInPanel';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  state.account = null;
  state.sendLink.mockReset().mockResolvedValue(null);
  state.openExternal.mockClear();
});

const PORTAL = 'https://portal.example';

async function show(ui: React.ReactElement) {
  await act(async () => {
    render(
      <ThemeProvider theme={buildTheme(false, '#336699', false)}>
        {ui}
      </ThemeProvider>,
    );
  });
}

it('offers each provider the account service has, and only those', async () => {
  await show(<AccountSignInPanel portalUrl={PORTAL} onSignedIn={vi.fn()} />);

  const apple = screen.getByRole('link', { name: 'Apple' });
  const start = new URL(apple.getAttribute('href')!);
  expect(start.origin + start.pathname).toBe(`${PORTAL}/api/auth/apple/start`);
  expect(start.searchParams.get('next')).toBe(window.location.href);
  expect(screen.getByRole('link', { name: 'Google' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'GitHub' })).toBeNull();
});

it('opens a provider in the system browser from an app window', async () => {
  state.providers = { ...state.providers, github: true };
  await show(
    <AccountSignInViaBrowser portalUrl={PORTAL} onSignedIn={vi.fn()} />,
  );

  await act(async () => {
    screen.getByRole('button', { name: 'GitHub' }).click();
  });

  expect(state.openExternal).toHaveBeenCalledWith(
    `${PORTAL}/link?code=ABCD-EFGH&via=github`,
  );
});

it('in the desktop app, signing in in the browser is enough', async () => {
  state.inTauri = true;
  state.requested = [];
  const onSignedIn = vi.fn();
  await show(
    <AccountSignInViaBrowser portalUrl={PORTAL} onSignedIn={onSignedIn} />,
  );

  await act(async () => {
    screen.getByRole('button', { name: 'Google' }).click();
  });

  expect(state.requested).toEqual(['C']);
  expect(state.openExternal).toHaveBeenLastCalledWith(
    `${PORTAL}/link?code=ABCD-EFGH&via=google&return=app`,
  );

  // Another request's handoff is not this one's.
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('atomic-deep-link', {
        detail: 'atomic://account-return?code=ZZZZ-ZZZZ&handoff=X',
      }),
    );
  });
  expect(state.redeem).not.toHaveBeenCalled();

  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('atomic-deep-link', {
        detail: 'atomic://account-return?code=ABCD-EFGH&handoff=H1',
      }),
    );
  });
  expect(state.redeem).toHaveBeenCalledWith(PORTAL, 'DC', 'H1', 'V');
  expect(onSignedIn).toHaveBeenCalledOnce();
  state.inTauri = false;
});

it('offers the passkey only where this device has something to sign in with', async () => {
  const device = (passkeyPlatformAuthenticator: boolean) =>
    vi.stubGlobal(
      'PublicKeyCredential',
      Object.assign(function () {}, {
        getClientCapabilities: async () => ({
          passkeyPlatformAuthenticator,
          hybridTransport: false,
        }),
      }),
    );
  const credentials = { create() {}, get() {} };
  vi.stubGlobal('navigator', { ...navigator, credentials });
  vi.stubGlobal('isSecureContext', true);

  device(false);
  await show(<AccountSignInPanel portalUrl={PORTAL} onSignedIn={vi.fn()} />);
  expect(screen.queryByRole('button', { name: /passkey/i })).toBeNull();
  cleanup();

  device(true);
  await show(<AccountSignInPanel portalUrl={PORTAL} onSignedIn={vi.fn()} />);
  expect(screen.getByRole('button', { name: /passkey/i })).toBeTruthy();
});

it('replaces the form with the confirmation once the email link is sent', async () => {
  await show(
    <AccountSignInPanel
      portalUrl={PORTAL}
      onSignedIn={vi.fn()}
      initialEmail='me@example.com'
    />,
  );

  await act(async () => {
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
  });

  expect(screen.getByRole('status').textContent).toContain(
    'We sent a link to me@example.com.',
  );
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Apple' })).toBeNull();

  await act(async () => {
    screen.getByRole('button', { name: 'Back' }).click();
  });

  expect(screen.queryByRole('status')).toBeNull();
  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(
    'me@example.com',
  );
});

async function sendMailLink(onSignedIn: () => void, agent?: Agent) {
  vi.useFakeTimers();
  await show(
    <AccountSignInPanel
      portalUrl={PORTAL}
      onSignedIn={onSignedIn}
      initialEmail='me@example.com'
      agent={agent}
    />,
  );
  await act(async () => {
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
  });
}

const nextPoll = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(2100);
  });

it('waits for the new sign-in when an older session is already here', async () => {
  const onSignedIn = vi.fn();
  state.account = { email: 'me@example.com', fresh_sign_in: false };
  await sendMailLink(onSignedIn);

  await nextPoll();
  await nextPoll();
  expect(onSignedIn).not.toHaveBeenCalled();

  // The link was opened: the service now reports a fresh sign-in.
  state.account = { email: 'me@example.com', fresh_sign_in: true };
  await nextPoll();
  expect(onSignedIn).toHaveBeenCalledOnce();
});

it('continues on any session when the service does not report freshness', async () => {
  const onSignedIn = vi.fn();
  await sendMailLink(onSignedIn);

  await nextPoll();
  expect(onSignedIn).not.toHaveBeenCalled();

  state.account = { email: 'me@example.com' };
  await nextPoll();
  expect(onSignedIn).toHaveBeenCalledOnce();
});

const PORTAL_EMAIL_PAGE = `${PORTAL}/link?via=email&email=me%40example.com`;

it('continues on the portal when only that can do the bot check', async () => {
  const onSignedIn = vi.fn();
  state.sendLink.mockRejectedValue(new BotCheckRequiredError('Go there.'));
  await sendMailLink(onSignedIn);

  expect(state.openExternal).toHaveBeenCalledExactlyOnceWith(PORTAL_EMAIL_PAGE);
  expect(screen.queryByRole('alert')).toBeNull();
  // A blocked pop-up leaves the link.
  expect(
    screen.getByRole('link', { name: /open it here/i }).getAttribute('href'),
  ).toBe(PORTAL_EMAIL_PAGE);

  await nextPoll();
  expect(onSignedIn).not.toHaveBeenCalled();

  state.account = { email: 'me@example.com', fresh_sign_in: true };
  await nextPoll();
  await nextPoll();
  expect(onSignedIn).toHaveBeenCalledOnce();
});

it('goes back from the bot check to the form with the address', async () => {
  state.sendLink.mockRejectedValue(new BotCheckRequiredError('Go there.'));
  await sendMailLink(vi.fn());

  await act(async () => {
    screen.getByRole('button', { name: 'Back' }).click();
  });

  expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(
    'me@example.com',
  );
});

it('shows any other refusal as it is', async () => {
  state.sendLink.mockRejectedValue(new Error('Wait a minute.'));
  await sendMailLink(vi.fn());

  expect(screen.getByRole('alert').textContent).toBe('Wait a minute.');
  expect(state.openExternal).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox')).toBeTruthy();
});

it('keeps the guest identity here while the portal does the bot check', async () => {
  const keys = await Agent.generateKeyPair();
  const guest = Agent.fromSecret(
    Agent.buildSecret(keys.privateKey, `did:ad:agent:${keys.publicKey}`),
    'js',
  );
  const onSignedIn = vi.fn();
  state.sendLink.mockRejectedValue(new BotCheckRequiredError('Go there.'));
  await sendMailLink(onSignedIn, guest);

  // Offered to the service first, and never carried in the portal's address.
  expect(state.sendLink).toHaveBeenCalledWith('me@example.com', guest);
  expect(state.openExternal).toHaveBeenCalledExactlyOnceWith(PORTAL_EMAIL_PAGE);

  state.account = { email: 'me@example.com', fresh_sign_in: true };
  await nextPoll();
  // Only the session is reported: no identity comes back to replace it with.
  expect(onSignedIn).toHaveBeenCalledExactlyOnceWith();
});
