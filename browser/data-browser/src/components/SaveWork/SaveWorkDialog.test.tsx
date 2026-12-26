// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import { DialogGlobalContextProvider } from '@tomic/ui/components/Dialog/DialogGlobalContextProvider';
import { StoreContext, type Agent, type Store } from '@tomic/react';
import { buildTheme } from '../../styling';

const state = vi.hoisted(() => ({
  cookie: true,
  toast: vi.fn(),
  panelAgent: undefined as unknown,
  inTauri: false,
  signInWithIdentity: vi.fn(async (_agent: unknown): Promise<string> => 'x'),
}));
const ME = 'did:ad:agent:abc';
const fakeAgent = { subject: ME } as Agent;
const fakeStore = { getAgent: () => fakeAgent } as unknown as Store;

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useCurrentAgent: () => [fakeAgent],
}));
vi.mock('@tanstack/react-router', async original => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useLocation: () => ({ pathname: '/app/settings' }),
}));
vi.mock('../../helpers/managed/cloudSync', async original => ({
  ...(await original<typeof import('../../helpers/managed/cloudSync')>()),
  getAccountServiceUrl: () => 'https://atomic.place',
}));
vi.mock('../../helpers/managed/agentSession', async original => ({
  ...(await original<typeof import('../../helpers/managed/agentSession')>()),
  signInWithIdentity: state.signInWithIdentity,
}));
vi.mock('../../helpers/managed/session', async original => ({
  ...(await original<typeof import('../../helpers/managed/session')>()),
  getManagedAccountOrNull: async () => ({ email: 'ann@example.com' }),
}));

vi.mock('react-hot-toast', () => ({ toast: { success: state.toast } }));
vi.mock('../../helpers/tauri', async original => ({
  ...(await original<typeof import('../../helpers/tauri')>()),
  isRunningInTauri: () => state.inTauri,
}));
vi.mock('../../helpers/managed/deviceLink', async original => ({
  ...(await original<typeof import('../../helpers/managed/deviceLink')>()),
  canHoldProviderCookie: () => state.cookie,
}));
vi.mock('../../views/getting-started/AccountSignInPanel', () => ({
  AccountSignInPanel: ({
    onSignedIn,
    agent,
    hideSecret,
  }: {
    onSignedIn: () => void;
    agent?: unknown;
    hideSecret?: boolean;
  }) => {
    state.panelAgent = agent;

    return (
      <>
        <button onClick={onSignedIn}>panel</button>
        {!hideSecret && <span>secret field</span>}
      </>
    );
  },
  signInAccountWithSecret: async (secret: string, tried?: string) =>
    secret === 'held' ? `already open with ${tried}` : null,
  AccountSignInViaBrowser: ({
    onSignedIn,
    offerSecret,
  }: {
    onSignedIn: () => void;
    offerSecret?: boolean;
  }) => (
    <button onClick={onSignedIn}>
      {offerSecret ? 'browser or secret' : 'browser'}
    </button>
  ),
}));

import { SAVE_ADOPT_TIMEOUT_MS, SaveWorkContent } from './SaveWorkContent';
import { SaveWorkDialogHost } from './SaveWorkDialog';
import { openSaveWorkDialog } from './saveWorkDialogState';
import {
  clearManagedAccountBinding,
  writeManagedAccountBinding,
} from '../../helpers/managed/binding';

const renderContent = (portalUrl: string | null, onDone = vi.fn()) => {
  render(
    <StoreContext.Provider value={fakeStore}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <SaveWorkContent portalUrl={portalUrl} onDone={onDone} />
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  return onDone;
};

beforeEach(() => {
  state.cookie = true;
  state.inTauri = false;
  clearManagedAccountBinding();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

vi.mock('../../hooks/useConnectDeviceProps', () => ({
  useConnectDeviceProps: () => ({
    pairNodeDid: null,
    showPairing: false,
    canTakeCode: false,
    serverName: 'example.com',
    onAddServer: vi.fn(),
  }),
}));

it('without a service shows only the pairing form', () => {
  const onDone = renderContent(null);

  expect(screen.queryByText('panel')).toBeNull();
  expect(screen.getByTestId('connect-device-add')).toBeTruthy();
  expect(onDone).not.toHaveBeenCalled();
});

it('registers by email with the identity this browser holds', () => {
  renderContent('https://portal.example');

  expect(state.panelAgent).toBe(fakeAgent);
});

it('keeps connecting a device or server under Advanced, closed', async () => {
  renderContent('https://portal.example');

  expect(screen.getByText('panel')).toBeTruthy();
  expect(screen.queryByTestId('connect-device-add')).toBeNull();

  fireEvent.click(screen.getByText('Advanced'));
  expect(await screen.findByTestId('connect-device-add')).toBeTruthy();
  // That is for an identity that was tried and refused.
  expect(screen.queryByTestId('another-secret')).toBeNull();
});

it('names where the email goes when the service is not this site', () => {
  state.cookie = false;
  renderContent('https://portal.example');

  expect(screen.getByTestId('save-work-disclosure').textContent).toBe(
    'Your email and an encrypted backup of your identity go to portal.example.',
  );
});

it('says nothing about it on the service’s own site', () => {
  renderContent('https://portal.example');

  expect(screen.queryByTestId('save-work-disclosure')).toBeNull();
});

it('without a portal closes once a device link makes the identity linked', () => {
  const onDone = renderContent(null);

  act(() => writeManagedAccountBinding('ann@example.com', 'did:ad:agent:abc'));
  expect(onDone).toHaveBeenCalled();
});

it('uses the browser sign-in where the app cannot hold the cookie', () => {
  state.cookie = false;
  renderContent('https://portal.example');

  expect(screen.getByText('browser')).toBeTruthy();
});

it('offers the secret next to it only in an app', () => {
  state.cookie = false;
  state.inTauri = true;
  renderContent('https://portal.example');

  expect(screen.getByText('browser or secret')).toBeTruthy();
});

it('closes with a toast once the account has adopted this identity', () => {
  const onDone = renderContent('https://portal.example');

  act(() => screen.getByText('panel').click());
  expect(screen.getByTestId('save-work-linking')).toBeTruthy();
  expect(onDone).not.toHaveBeenCalled();

  act(() => writeManagedAccountBinding('ann@example.com', 'did:ad:agent:abc'));
  expect(state.toast).toHaveBeenCalledWith('Saved as ann@example.com');
  expect(onDone).toHaveBeenCalled();
});

it('follows a binding another tab wrote (storage event, no in-tab notify)', () => {
  const onDone = renderContent('https://portal.example');

  act(() => screen.getByText('panel').click());
  expect(onDone).not.toHaveBeenCalled();

  act(() => {
    localStorage.setItem(
      'atomic-managed-account-binding',
      JSON.stringify({
        owner_email: 'ann@example.com',
        expected_agent_subject: 'did:ad:agent:abc',
      }),
    );
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'atomic-managed-account-binding' }),
    );
  });
  expect(onDone).toHaveBeenCalled();
});

it('stops waiting after the timeout and offers a retry', () => {
  vi.useFakeTimers();

  try {
    const onDone = renderContent('https://portal.example');

    act(() => screen.getByText('panel').click());
    expect(screen.getByTestId('save-work-linking')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(SAVE_ADOPT_TIMEOUT_MS + 1);
    });
    expect(screen.getByTestId('save-work-failed')).toBeTruthy();
    expect(screen.queryByTestId('save-work-linking')).toBeNull();

    act(() => screen.getByTestId('save-work-retry').click());
    expect(screen.getByTestId('save-work-linking')).toBeTruthy();

    act(() =>
      writeManagedAccountBinding('ann@example.com', 'did:ad:agent:abc'),
    );
    expect(onDone).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

describe('signing in with the identity held here', () => {
  async function press() {
    render(
      <StoreContext.Provider value={fakeStore}>
        <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
          <DialogGlobalContextProvider>
            <SaveWorkDialogHost />
          </DialogGlobalContextProvider>
        </ThemeProvider>
      </StoreContext.Provider>,
    );
    await act(async () => openSaveWorkDialog('sign-in'));
  }

  beforeEach(() => {
    HTMLDialogElement.prototype.showModal ??= () => undefined;
    HTMLDialogElement.prototype.close ??= () => undefined;
  });

  it('is done without a form when the account knows it', async () => {
    state.signInWithIdentity.mockResolvedValue('signed-in');
    await press();

    expect(state.signInWithIdentity).toHaveBeenCalledExactlyOnceWith(fakeAgent);
    expect(state.toast).toHaveBeenCalledWith('Signed in as ann@example.com');
    expect(screen.queryByText('panel')).toBeNull();

    // Each press asks again; a page load only does so once.
    await act(async () => openSaveWorkDialog('sign-in'));
    expect(state.signInWithIdentity).toHaveBeenCalledTimes(2);
  });

  it('says why it asks more when the account does not know it, and does not ask for the same secret', async () => {
    state.signInWithIdentity.mockResolvedValue('unlinked');
    await press();

    expect(await screen.findByText('panel')).toBeTruthy();
    const why = screen.getByTestId('held-identity-unlinked').textContent;
    expect(why).toContain('This app is open with your secret');
    // Only promised for an account that has this secret, or none.
    expect(why).toContain('If your account keeps a backup of this same secret');
    expect(why).toContain('another secret, that stays as it is');
    expect(screen.queryByText('secret field')).toBeNull();
    expect(screen.queryByTestId('another-secret')).toBeNull();
  });

  it('takes another secret under Advanced, and knows the one it is open with', async () => {
    state.signInWithIdentity.mockResolvedValue('unlinked');
    await press();
    await screen.findByText('panel');
    fireEvent.click(screen.getByText('Advanced'));

    const field = await screen.findByLabelText('Sign in with another secret');

    const submit = async (value: string) => {
      fireEvent.change(field, { target: { value } });
      await act(async () => {
        fireEvent.submit(field.closest('form')!);
      });
    };

    await submit('held');
    expect(screen.getByText(`already open with ${ME}`)).toBeTruthy();
    await submit('other');
    expect(screen.getByTestId('save-work-linking')).toBeTruthy();
  });

  it('does not call no answer unlinked: it offers to try again', async () => {
    state.signInWithIdentity.mockResolvedValue('unavailable');
    await press();

    await screen.findByTestId('sign-in-unavailable');
    expect(screen.queryByText('panel')).toBeNull();
    expect(screen.queryByTestId('held-identity-unlinked')).toBeNull();

    state.signInWithIdentity.mockResolvedValue('signed-in');
    fireEvent.click(screen.getByText('Try again'));
    await waitFor(() => expect(state.toast).toHaveBeenCalled());
  });

  it('is not a way to register: that opens the form at once', async () => {
    await press();
    state.signInWithIdentity.mockClear();
    await act(async () => openSaveWorkDialog());
    expect(state.signInWithIdentity).not.toHaveBeenCalled();
    expect(await screen.findByText('secret field')).toBeTruthy();
  });
});
