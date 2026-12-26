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

const LINK_ONLY = vi.hoisted(() => ({ magicLink: null, codeRequest: null }));
const state = vi.hoisted(() => ({
  providers: {
    google: true,
    apple: true,
    github: false,
    microsoft: false,
    assisted_recovery: false,
  },
  openExternal: vi.fn(async (_url: string) => undefined),
  inTauri: false,
  requested: [] as (string | undefined)[],
  awaitLink: vi.fn((): Promise<string> => new Promise(() => undefined)),
  signInWithIdentity: vi.fn(
    async (_agent?: unknown): Promise<string> => 'signed-in',
  ),
  redeem: vi.fn(async (..._args: unknown[]) => true),
  account: null as null | { email: string; fresh_sign_in?: boolean },
  sendLink: vi.fn(
    async (..._args: unknown[]): Promise<SentAccountEmail> => LINK_ONLY,
  ),
  redeemCode: vi.fn(async (_request: string, _code: string) => undefined),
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
  signInWithEmailCode: state.redeemCode,
  getAccountProviders: async () => state.providers,
}));
vi.mock('../../helpers/managed/agentSession', () => ({
  signInWithIdentity: state.signInWithIdentity,
}));
vi.mock('../../helpers/managed/deviceLink', async original => ({
  parseAccountReturn: (
    await original<typeof import('../../helpers/managed/deviceLink')>()
  ).parseAccountReturn,
  approvalUrl: (portal: string, code: string) => `${portal}/link?code=${code}`,
  awaitDeviceLink: state.awaitLink,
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
import {
  BotCheckRequiredError,
  EmailCodeSpentError,
  type SentAccountEmail,
} from '../../helpers/managed/accountProviders';
import {
  AccountSignInPanel,
  AccountSignInViaBrowser,
} from './AccountSignInPanel';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  state.account = null;
  state.inTauri = false;
  state.requested = [];
  state.awaitLink.mockClear();
  state.signInWithIdentity.mockReset().mockResolvedValue('signed-in');
  state.sendLink.mockReset().mockResolvedValue(LINK_ONLY);
  state.redeemCode.mockReset().mockResolvedValue(undefined);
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

const SIGN_IN = 'Sign in with portal.example';

const press = (name: string) =>
  act(async () => {
    screen.getByRole('button', { name }).click();
  });

const EMAIL_LINK = 'Email me a link';

it('offers the email link and one button, not the separate options', async () => {
  state.providers = { ...state.providers, github: true };
  await show(
    <AccountSignInViaBrowser portalUrl={PORTAL} onSignedIn={vi.fn()} />,
  );

  expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual([
    EMAIL_LINK,
    SIGN_IN,
  ]);
  expect(screen.queryByRole('link')).toBeNull();
  expect(state.requested).toEqual([]);
});

it('opens the system browser without an option from the button', async () => {
  await show(
    <AccountSignInViaBrowser
      portalUrl={PORTAL}
      onSignedIn={vi.fn()}
      initialEmail='me@example.com'
    />,
  );

  await press(SIGN_IN);

  // No `return=app`: a browser app cannot be sent back to. No address either.
  expect(state.requested).toEqual([undefined]);
  expect(state.openExternal).toHaveBeenCalledExactlyOnceWith(
    `${PORTAL}/link?code=ABCD-EFGH`,
  );
  expect(screen.getByTestId('link-user-code').textContent).toContain(
    'ABCD-EFGH',
  );
});

it('takes the typed address along to the browser for an email link', async () => {
  await show(
    <AccountSignInViaBrowser
      portalUrl={PORTAL}
      onSignedIn={vi.fn()}
      initialEmail='old@example.com'
    />,
  );

  const field = screen.getByLabelText<HTMLInputElement>('Email');
  expect(field.value).toBe('old@example.com');
  fireEvent.change(field, { target: { value: 'new@example.com' } });
  await press(EMAIL_LINK);

  expect(state.openExternal).toHaveBeenCalledExactlyOnceWith(
    `${PORTAL}/link?code=ABCD-EFGH&via=email&email=new%40example.com`,
  );
  expect(screen.getByTestId('link-user-code').textContent).toContain(
    'ABCD-EFGH',
  );
});

it('names the product on its own account service', async () => {
  await show(
    <AccountSignInViaBrowser
      portalUrl='https://atomic.place/'
      onSignedIn={vi.fn()}
    />,
  );

  expect(
    screen.getByRole('button', { name: 'Sign in with atomic.place' }),
  ).toBeTruthy();
});

it('keeps the same request when either way in is pressed again', async () => {
  await show(
    <AccountSignInViaBrowser
      portalUrl={PORTAL}
      onSignedIn={vi.fn()}
      initialEmail='me@example.com'
    />,
  );

  await press(SIGN_IN);
  await press(EMAIL_LINK);
  await press(SIGN_IN);

  expect(state.requested).toHaveLength(1);
  expect(state.awaitLink).toHaveBeenCalledOnce();
  expect(state.openExternal.mock.calls).toEqual([
    [`${PORTAL}/link?code=ABCD-EFGH`],
    [`${PORTAL}/link?code=ABCD-EFGH&via=email&email=me%40example.com`],
    [`${PORTAL}/link?code=ABCD-EFGH`],
  ]);
});

it.each([
  ['expired', () => Promise.resolve('expired')],
  ['failed', () => Promise.reject(new Error('Lost contact'))],
])('can start again after a request that %s', async (_name, outcome) => {
  const onSignedIn = vi.fn();
  state.awaitLink.mockImplementationOnce(outcome);
  await show(
    <AccountSignInViaBrowser portalUrl={PORTAL} onSignedIn={onSignedIn} />,
  );

  await press(SIGN_IN);
  expect(screen.getByRole('alert').textContent).toContain('expired');
  expect(screen.queryByTestId('link-user-code')).toBeNull();
  expect(onSignedIn).not.toHaveBeenCalled();

  state.awaitLink.mockResolvedValueOnce('linked');
  await press(SIGN_IN);
  expect(state.requested).toHaveLength(2);
  expect(onSignedIn).toHaveBeenCalledOnce();
});

it('signs in with a secret without opening the browser', async () => {
  const keys = await Agent.generateKeyPair();
  const secret = Agent.buildSecret(
    keys.privateKey,
    `did:ad:agent:${keys.publicKey}`,
  );
  const onSignedIn = vi.fn();
  await show(
    <AccountSignInViaBrowser
      portalUrl={PORTAL}
      onSignedIn={onSignedIn}
      offerSecret
    />,
  );

  await press('Sign in with secret');
  const field = screen.getByLabelText('Your Atomic secret');

  const submit = async (value: string) => {
    fireEvent.change(field, { target: { value } });

    await press('Sign in');
  };

  await submit('nonsense');
  expect(screen.getByRole('alert').textContent).toContain(
    'not an Atomic secret',
  );
  expect(onSignedIn).not.toHaveBeenCalled();

  // Two different things: the service knows no such account, or did not say.
  state.signInWithIdentity.mockResolvedValueOnce('unlinked');
  await submit(secret);
  expect(screen.getByRole('alert').textContent).toContain(
    'No atomic.place account uses this secret yet',
  );
  state.signInWithIdentity.mockResolvedValueOnce('unavailable');
  await submit(secret);
  expect(screen.getByRole('alert').textContent).toContain(
    'could not check this secret',
  );
  expect(onSignedIn).not.toHaveBeenCalled();

  await submit(secret);
  expect(state.signInWithIdentity).toHaveBeenCalledTimes(3);
  expect(onSignedIn).toHaveBeenCalledOnce();
  expect(state.requested).toEqual([]);
  expect(state.openExternal).not.toHaveBeenCalled();
});

it('in the desktop app, signing in in the browser is enough', async () => {
  state.inTauri = true;
  const onSignedIn = vi.fn();
  await show(
    <AccountSignInViaBrowser
      portalUrl={PORTAL}
      onSignedIn={onSignedIn}
      initialEmail='me@example.com'
    />,
  );

  await press(SIGN_IN);
  await press(EMAIL_LINK);

  expect(state.requested).toEqual(['C']);
  expect(state.openExternal.mock.calls).toEqual([
    [`${PORTAL}/link?code=ABCD-EFGH&return=app`],
    [
      `${PORTAL}/link?code=ABCD-EFGH&via=email&return=app&email=me%40example.com`,
    ],
  ]);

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

const WITH_CODE = { magicLink: null, codeRequest: 'CR' };
const codeField = () =>
  screen.getByLabelText<HTMLInputElement>('Code from the email');

const type = (value: string) =>
  act(async () => {
    fireEvent.change(codeField(), { target: { value } });
  });

const pressEnter = () =>
  act(async () => {
    fireEvent.submit(codeField().closest('form')!);
  });

it('signs in with the code by itself at the sixth digit, only once', async () => {
  const onSignedIn = vi.fn();
  state.sendLink.mockResolvedValue(WITH_CODE);
  await sendMailLink(onSignedIn);

  expect(screen.getByRole('status').textContent).toContain('me@example.com');
  expect(codeField().getAttribute('autocomplete')).toBe('one-time-code');
  expect(codeField().getAttribute('inputmode')).toBe('numeric');

  await type('123 45');
  expect(codeField().value).toBe('12345');
  expect(state.redeemCode).not.toHaveBeenCalled();

  await type('123 456');
  await pressEnter();
  expect(state.redeemCode).toHaveBeenCalledExactlyOnceWith('CR', '123456');
  expect(onSignedIn).toHaveBeenCalledOnce();

  // The poll for the link finds the same session.
  state.account = { email: 'me@example.com', fresh_sign_in: true };
  await nextPoll();
  await nextPoll();
  expect(onSignedIn).toHaveBeenCalledOnce();
});

it('continues once when the link is opened while the code is checked', async () => {
  const onSignedIn = vi.fn();
  let refuse!: (error: Error) => void;
  state.sendLink.mockResolvedValue(WITH_CODE);
  state.redeemCode.mockReturnValue(
    new Promise((_, reject) => {
      refuse = reject;
    }),
  );
  await sendMailLink(onSignedIn);
  await type('123456');
  expect(codeField().readOnly).toBe(true);

  state.account = { email: 'me@example.com', fresh_sign_in: true };
  await nextPoll();
  await act(async () => refuse(new Error('Already used.')));

  expect(onSignedIn).toHaveBeenCalledOnce();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('takes a pasted code whole, whatever was typed before', async () => {
  state.sendLink.mockResolvedValue(WITH_CODE);
  await sendMailLink(vi.fn());
  await type('98');

  await act(async () => {
    fireEvent.paste(codeField(), {
      clipboardData: { getData: () => ' 123-456 ' },
    });
  });

  expect(codeField().value).toBe('123456');
  expect(state.redeemCode).toHaveBeenCalledExactlyOnceWith('CR', '123456');
});

it('shows a wrong code at the field and takes another', async () => {
  const onSignedIn = vi.fn();
  state.sendLink.mockResolvedValue(WITH_CODE);
  state.redeemCode.mockRejectedValueOnce(new Error('Wrong code.'));
  await sendMailLink(onSignedIn);
  await type('111111');

  const alert = screen.getByRole('alert');
  expect(alert.textContent).toBe('Wrong code.');
  expect(codeField().getAttribute('aria-describedby')).toBe(alert.id);
  expect(onSignedIn).not.toHaveBeenCalled();
  // Not sent again by itself.
  expect(state.redeemCode).toHaveBeenCalledOnce();

  await type('222222');
  expect(state.redeemCode).toHaveBeenLastCalledWith('CR', '222222');
  expect(onSignedIn).toHaveBeenCalledOnce();
});

it('sends the same code again after an error when asked to', async () => {
  const onSignedIn = vi.fn();
  state.sendLink.mockResolvedValue(WITH_CODE);
  state.redeemCode.mockRejectedValueOnce(new Error('No connection.'));
  await sendMailLink(onSignedIn);
  await type('123456');
  await press('Sign in');

  expect(state.redeemCode).toHaveBeenCalledTimes(2);
  expect(onSignedIn).toHaveBeenCalledOnce();
});

it('offers a new email once the code is no use', async () => {
  const onSignedIn = vi.fn();
  state.sendLink.mockResolvedValueOnce(WITH_CODE);
  state.redeemCode.mockRejectedValueOnce(new EmailCodeSpentError('Expired.'));
  await sendMailLink(onSignedIn);
  await type('123456');

  expect(screen.getByRole('alert').textContent).toBe('Expired.');
  expect(screen.queryByRole('textbox')).toBeNull();

  state.sendLink.mockResolvedValueOnce({ magicLink: null, codeRequest: 'C2' });
  await press('Send a new email');
  expect(codeField().value).toBe('');
  await type('654321');
  expect(state.redeemCode).toHaveBeenLastCalledWith('C2', '654321');
  expect(onSignedIn).toHaveBeenCalledOnce();
});

it('drops the request when the person goes back to the address', async () => {
  state.sendLink.mockResolvedValueOnce(WITH_CODE);
  await sendMailLink(vi.fn());
  await press('Back');
  await act(async () => {
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
  });

  // The second email came from a service without codes.
  expect(screen.getByRole('status').textContent).toContain('We sent a link to');
  expect(screen.queryByRole('textbox')).toBeNull();
});
