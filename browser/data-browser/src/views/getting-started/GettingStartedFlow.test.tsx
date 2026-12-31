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
import { Agent } from '@tomic/lib';
import { buildTheme } from '../../styling';

const state = vi.hoisted(() => ({
  identity: { status: 'none' } as { status: string; agent?: string },
  /** The account has another identity than the one held here. */
  choice: false,
  portal: 'https://portal.example',
  hosted: false,
  unavailable: false,
  startLocalIdentity: vi.fn(),
  startWelcomeDrive: vi.fn(),
  nudge: vi.fn(),
  navigate: vi.fn(),
  setAgent: vi.fn(),
  setDrive: vi.fn(),
  setServer: vi.fn(),
  accountReady: vi.fn(),
  connectHosted: vi.fn(),
  connectRecorded: vi.fn(),
  discover: vi.fn(),
  setBaseURL: vi.fn(),
  recovery: vi.fn(),
  kept: [] as {
    subject: string;
    details?: { name: string; address?: string };
  }[],
  switchTo: vi.fn(async () => true),
  account: null as { email: string } | null,
  hasData: true,
  drive: 'did:ad:home',
  agent: { subject: 'did:ad:agent:test' } as { subject: string | undefined },
  agentName: 'Robin' as string | undefined,
  store: {
    notifyError: vi.fn(),
    ensurePrivateDrive: vi.fn(async () => undefined),
    getServerUrl: () => 'https://node.example',
    isUnhostedDrive: () => false,
    getAgent: () => state.agent,
    getDrive: () => state.drive,
    privateDriveSubject: async () => 'did:ad:home',
    // The home is titled after its owner, which means reading the Agent. The
    // literal subject is `core.properties.name`; this block is hoisted above
    // the imports, so it cannot say so by name.
    getResource: async (subject: string) => ({
      get: (prop: string) =>
        subject === 'did:ad:article' &&
        prop === 'https://atomicdata.dev/properties/drive'
          ? 'did:ad:shared'
          : subject === state.agent.subject &&
              prop === 'https://atomicdata.dev/properties/name'
            ? state.agentName
            : undefined,
      getClasses: () => [],
    }),
  },
  restoreVault: vi.fn(),
  restoreListed: vi.fn(),
  methods: [] as string[],
  identityProps: undefined as Record<string, unknown> | undefined,
  // What the identity this browser already holds has to bring along; see
  // helpers/bringAlong.test.ts for the decision itself.
  prepareIdentitySwitch: vi.fn<
    (
      store: unknown,
      to: unknown,
      ask: (drives: string[]) => Promise<boolean>,
    ) => Promise<string>
  >(async () => 'plain'),
  applyBroughtAlong: vi.fn(async () => true),
}));
vi.mock('../ResourceRow', () => ({
  ResourceRow: ({ subject }: { subject: string }) => <span>{subject}</span>,
}));
vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => state.store,
}));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({
    baseURL: 'https://node.example',
    setAgent: state.setAgent,
    setDrive: state.setDrive,
    setServer: state.setServer,
    setBaseURL: state.setBaseURL,
  }),
}));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => state.navigate,
}));
vi.mock('../../hooks/useKeptAccounts', () => ({
  useKeptAccounts: () => ({
    accounts: state.kept,
    busy: false,
    switchTo: state.switchTo,
  }),
}));
vi.mock('../../helpers/accountSwitch', () => ({
  listKeptAccounts: async () => state.kept,
}));
vi.mock('../../hooks/useWelcomeLayoutEffect', () => ({
  useWelcomeLayoutEffect: () => undefined,
}));
vi.mock('../../helpers/managed', () => ({
  PRODUCT_NAME: 'Atomic',
  clearManagedAccountBinding: vi.fn(),
  logoutManagedSession: vi.fn(),
}));
vi.mock('../../helpers/managed/signOut', () => ({
  endAccountSession: async () => logoutManagedSession(),
}));
vi.mock('../../helpers/managed/cloudSync', () => ({
  getAccountServiceUrl: () => state.portal,
}));
vi.mock('../../helpers/managed/agentSession', () => ({
  signInAccountForRecovery: state.accountReady,
}));
vi.mock('../../helpers/managed/deviceLink', () => ({
  canHoldProviderCookie: () => true,
}));
vi.mock('../../helpers/managed/session', () => ({
  getManagedAccount: async () => state.account,
  getManagedAccountOrNull: async () => state.account,
  accountAddress: (account: { email: string; address?: string }) =>
    account.address ?? account.email,
}));
vi.mock('../../helpers/managedServer', () => ({
  fetchManagedInfo: async () => null,
  isHostedDistribution: () => state.hosted,
  accountCreationTarget: () =>
    state.unavailable
      ? { kind: 'unavailable' }
      : state.portal
        ? { kind: 'portal', url: state.portal }
        : { kind: 'local' },
}));
vi.mock('../../helpers/managed/recovery', () => ({
  getUnlockableRecoverySecret: () => state.recovery(),
  getRecoverySecret: () => state.recovery(),
  readUnlockableCachedBackups: () => [],
  envelopeWrapperKinds: () => ({ hasPasskey: true, hasCode: false }),
  unlockMethods: () => state.methods,
  unlockBackup: () => promptForPasskey('get', {}),
  secretAccountConflict: (
    email: string,
    accountAgent: string,
    secretAgent: string,
  ) =>
    accountAgent === secretAgent ? null : { email, accountAgent, secretAgent },
}));
// The tests sign in with placeholder secrets; Agent.fromSecret is stubbed below.
vi.mock('../../helpers/verifyAgentSecret', async original => ({
  ...(await original<typeof import('../../helpers/verifyAgentSecret')>()),
  isAgentSecret: () => true,
}));
vi.mock('../../helpers/managed/vaultAutoBackup', () => ({
  ensureVaultBackup: vi.fn(),
  restoreFromVault: state.restoreVault,
  restoreListedDrives: state.restoreListed,
}));
vi.mock('../../helpers/managed/reconcile', () => ({
  accountIdentity: async () => state.identity,
  accountHasIdentity: async () => state.identity.status !== 'none',
  evaluateIdentityReconciliation: async () => ({ ok: !state.choice }),
  needsIdentityChoice: (result: { ok: boolean }) => !result.ok,
  connectHostedDrive: state.connectHosted,
  shortDid: (subject: string) => subject,
}));
vi.mock('../../helpers/discoverHomeServer', () => ({
  discoverHomeServerForApp: state.discover,
}));
vi.mock('../../helpers/managed/desktopDrive', async original => ({
  ...(await original<typeof import('../../helpers/managed/desktopDrive')>()),
  connectDesktopRecordedHome: state.connectRecorded,
}));
vi.mock('../../helpers/agentStorage', () => ({ saveAgentToIDB: vi.fn() }));
vi.mock('../../helpers/bringAlong', () => ({
  prepareIdentitySwitch: state.prepareIdentitySwitch,
  applyBroughtAlong: state.applyBroughtAlong,
}));
vi.mock('../../helpers/deviceLock', () => ({ beat: vi.fn() }));
vi.mock('../../helpers/privateDrive', () => ({
  fetchPrivateDriveSubject: async () => 'did:ad:home',
}));
vi.mock('../../helpers/driveData', () => ({
  deviceHasDriveData: async () => state.hasData,
}));
vi.mock('../../helpers/originNode', () => ({
  isOriginWithoutNode: () => false,
}));
vi.mock('../../helpers/startLocalIdentity', () => ({
  startLocalIdentity: state.startLocalIdentity,
}));
vi.mock('../../helpers/startWelcomeDrive', () => ({
  startWelcomeDrive: state.startWelcomeDrive,
}));
vi.mock('../../helpers/privateHomeNudge', () => ({
  privateHomeNudge: state.nudge,
}));
vi.mock('../../helpers/navigation', () => ({
  constructOpenURL: (subject: string) => `/app/show?subject=${subject}`,
}));
vi.mock('../../components/NewIdentitySection', () => ({
  NewIdentitySection: (props: Record<string, unknown>) => {
    state.identityProps = props;

    return <div>Create identity</div>;
  },
}));
vi.mock('./ConnectDeviceStep', () => ({
  ConnectDeviceStep: ({
    onRetry,
    onRestoring,
    onConnected,
  }: {
    onRetry: () => void;
    onRestoring: (running: boolean) => void;
    onConnected: (drive: string) => void;
  }) => (
    <>
      <button onClick={onRetry}>Connect device</button>
      <button onClick={() => onRestoring(true)}>Restore starts</button>
      <button onClick={() => onConnected('did:ad:home')}>Home arrives</button>
      <button onClick={() => onConnected('did:ad:other')}>Other arrives</button>
    </>
  ),
}));
vi.mock('../../components/Vault/LinkProviderPanel', () => ({
  LinkProviderPanel: () => null,
}));
vi.mock('../../components/Logo', () => ({ Logo: () => <div /> }));
vi.mock('../../components/Spinner', () => ({ Spinner: () => <div /> }));
vi.mock('../../components/forms/InputStyles', () => ({
  InputStyled: 'input',
  InputWrapper: ({ children }: React.PropsWithChildren) => (
    <div>{children}</div>
  ),
}));
vi.mock('./chrome', () => ({
  Shell: 'div',
  Title: 'h1',
  Subtitle: 'p',
  ErrorText: 'p',
  PillButton: ({
    children,
    onClick,
    disabled,
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  Page: 'div',
  FooterBar: 'div',
  BackLabel: 'span',
  Landing: 'div',
  Mark: () => null,
  ButtonStack: 'div',
  MarkLoading: ({ caption }: { caption: string }) => (
    <p role='status'>{caption}</p>
  ),
}));
import { currentDriveServerQuestion } from '../../components/DriveServerQuestion/driveServerQuestionState';
import { serverURLStorage } from '../../helpers/serverURLStorage';
import { GettingStartedFlow } from './GettingStartedFlow';
import { promptForPasskey } from '../../helpers/passkeyPrompt';
import { logoutManagedSession } from '../../helpers/managed';
import { ensureVaultBackup } from '../../helpers/managed/vaultAutoBackup';

const show = async (query = '') => {
  window.history.replaceState(null, '', `/app/welcome${query}`);
  await act(async () => {
    render(
      <ThemeProvider theme={buildTheme(false, '#336699', false)}>
        <GettingStartedFlow subject='https://node.example' />
      </ThemeProvider>,
    );
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  state.portal = 'https://portal.example';
  state.hosted = false;
  state.kept = [];
  state.identity = { status: 'none' };
  state.choice = false;
  state.unavailable = false;
  state.startLocalIdentity.mockResolvedValue({
    agent: { subject: 'did:ad:agent:new' },
    drive: 'did:ad:newhome',
  });
  state.startWelcomeDrive.mockResolvedValue({
    drive: 'did:ad:welcome',
    landing: 'did:ad:welcomedoc',
  });
  state.recovery.mockResolvedValue(null);
  state.account = null;
  state.accountReady.mockResolvedValue('signed-in');
  state.connectHosted.mockResolvedValue(true);
  state.discover.mockResolvedValue(false);
  state.connectRecorded.mockResolvedValue(false);
  state.agent = { subject: 'did:ad:agent:test' };
  state.hasData = true;
  state.drive = 'did:ad:home';
  state.restoreVault.mockResolvedValue({
    status: 'no-backup',
    reason: 'no backup',
  });
  state.prepareIdentitySwitch.mockResolvedValue('plain');
  state.identityProps = undefined;
  vi.spyOn(Agent, 'fromSecret').mockResolvedValue({
    subject: 'did:ad:agent:test',
  } as Agent);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps secret sign-in reachable when a portal is configured', async () => {
  await show();
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByLabelText('Agent secret')).toBeTruthy();
});

it.each([true, false])(
  'offers exactly Get started and Sign in (hosted: %s)',
  async hosted => {
    state.hosted = hosted;
    state.portal = hosted ? 'https://portal.example' : '';
    await show();
    expect(
      screen.getAllByRole('button').map(button => button.textContent),
    ).toEqual(['Get started', 'Sign in']);
  },
);

it('starts with a real local identity and lands on the Start here document of the Welcome drive, without a nudge', async () => {
  await show();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
  });
  expect(state.startLocalIdentity).toHaveBeenCalledWith(state.store);
  expect(state.setAgent).toHaveBeenCalledWith({ subject: 'did:ad:agent:new' });
  expect(state.startWelcomeDrive).toHaveBeenCalledWith(
    state.store,
    'did:ad:newhome',
    expect.arrayContaining([expect.objectContaining({ id: 'edit' })]),
  );
  expect(state.setDrive).toHaveBeenCalledWith('did:ad:welcome');
  expect(state.navigate).toHaveBeenCalledWith(
    '/app/show?subject=did:ad:welcomedoc',
  );
  expect(state.nudge).not.toHaveBeenCalled();
});

// Joep's phone, 25 Dec 2026: signed in on the website, then Get started in the
// app made a new identity that carried his address and had none of his drives.
it.each(['backup', 'linked', 'unknown'])(
  'opens the account instead of making a new identity when signed in (identity: %s)',
  async status => {
    state.agent = { subject: undefined };
    state.account = { email: 'robin@example.com' };
    state.identity = { status, agent: 'did:ad:agent:robin' };
    await show();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
    });
    expect(state.startLocalIdentity).not.toHaveBeenCalled();
    expect(state.setAgent).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Get started' })).toBeNull();
  },
);

it('stays on the sign-in step when the account has another identity than this browser', async () => {
  state.account = { email: 'robin@example.com' };
  state.choice = true;
  await show();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  });
  expect(await screen.findByText('Continue where you started')).toBeTruthy();
  expect(state.navigate).not.toHaveBeenCalled();
});

it('starts with a new identity when the account has none yet', async () => {
  state.account = { email: 'robin@example.com' };
  await show();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
  });
  expect(state.startLocalIdentity).toHaveBeenCalledOnce();
});

it('lets someone sign out of an account whose identity is elsewhere, to start anew', async () => {
  state.agent = { subject: undefined };
  state.account = { email: 'robin@example.com' };
  state.identity = { status: 'linked', agent: 'did:ad:agent:robin' };
  await show();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
  });
  await screen.findByText('Continue where you started');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  });
  expect(screen.getByRole('button', { name: 'Get started' })).toBeTruthy();
});

it('opens the personal drive when the welcome drive cannot be made', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  state.startWelcomeDrive.mockRejectedValue(new Error('No room'));
  await show();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
  });
  expect(state.setDrive).toHaveBeenCalledWith('did:ad:newhome');
  expect(state.navigate).toHaveBeenCalledWith(
    '/app/show?subject=did:ad:newhome',
  );
  expect(log).toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
  log.mockRestore();
});

it('shows the error and keeps the choice when starting fails', async () => {
  state.startLocalIdentity.mockRejectedValue(new Error('No storage'));
  await show();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
  });
  expect(screen.getByRole('alert').textContent).toBe('No storage');
  expect(screen.getByRole('button', { name: 'Get started' })).toBeTruthy();
  expect(state.navigate).not.toHaveBeenCalled();
});

it('offers no Get started on a node that has an owner', async () => {
  state.unavailable = true;
  await show();
  expect(screen.queryByRole('button', { name: 'Get started' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
});

it('offers a link to an app to a newcomer, and returns there when started', async () => {
  await show(`?return_to=${encodeURIComponent('/app/apps?app=learning')}`);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
  });
  expect(state.navigate).toHaveBeenCalledExactlyOnceWith(
    '/app/apps?app=learning',
  );
});

it('opens settings requests directly at unlock', async () => {
  await show('?return_to=agent');
  expect(screen.getByLabelText('Agent secret')).toBeTruthy();
});

it('opens an account kept on this device with one click, and asks for another one to sign in', async () => {
  state.kept = [{ subject: 'did:ad:agent:kept', details: { name: 'Work' } }];
  // Without a session, the backup cached here is the kept account's own.
  state.recovery.mockResolvedValue({
    agent_subject: 'atomic:agent:kept',
    owner_email: 'work@example.com',
  });
  await show('?step=signin');

  await waitFor(() =>
    expect(screen.getByText('or sign in to another account')).toBeTruthy(),
  );
  expect(screen.queryByText('work@example.com')).toBeNull();
  expect(screen.getByLabelText('Agent secret')).toBeTruthy();
  fireEvent.click(screen.getByTitle('Switch to Work'));
  expect(state.switchTo).toHaveBeenCalledWith('did:ad:agent:kept');
});
it('preserves private-drive unlock', async () => {
  await show('?next=did%3Aad%3Ashared');
  expect(
    screen.getByRole('heading', { name: 'Unlock this drive' }),
  ).toBeTruthy();
  expect(screen.getByLabelText('Agent secret')).toBeTruthy();
});

it('signs in with the same passkey button and code-or-secret field as every unlock screen', async () => {
  state.methods = ['passkey', 'code'];
  state.recovery.mockResolvedValue({
    owner_email: 'joep@ontola.io',
    agent_subject: 'did:ad:agent:test',
    format_version: 2,
  });
  await show('?step=signin');
  expect(
    await screen.findByRole('button', { name: 'Use your passkey' }),
  ).toBeTruthy();
  expect(screen.getByLabelText('Recovery code or secret')).toBeTruthy();
  expect(
    screen.queryByRole('button', { name: 'Use a recovery code instead' }),
  ).toBeNull();
  state.methods = [];
});

it('offers a way out of a passkey prompt that never shows', async () => {
  vi.stubGlobal('navigator', {
    credentials: { get: () => new Promise(() => {}) },
  });
  state.methods = ['passkey', 'code'];
  state.recovery.mockResolvedValue({
    owner_email: 'joep@ontola.io',
    agent_subject: 'did:ad:agent:test',
    format_version: 2,
  });
  await show('?step=signin');
  const passkey = await screen.findByRole('button', {
    name: 'Use your passkey',
  });

  vi.useFakeTimers();

  try {
    await act(async () => fireEvent.click(passkey));
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' })),
    );
  } finally {
    vi.useRealTimers();
    state.methods = [];
  }

  expect(document.body.textContent).toContain(
    'Your browser never showed the passkey prompt.',
  );
  expect(
    (screen.getByLabelText('Recovery code or secret') as HTMLInputElement)
      .disabled,
  ).toBe(false);
});

it('preserves new-account creation from the portal', async () => {
  state.agent = { subject: undefined };
  await show('?from_portal=true&email=new%40example.com');
  expect(screen.getByText('Create identity')).toBeTruthy();
});

describe('a portal link in a browser that holds an identity', () => {
  it('keeps that identity and goes home, for the reconcile gate to adopt', async () => {
    await show('?from_portal=true&email=new%40example.com');
    expect(screen.queryByText('Create identity')).toBeNull();
    expect(state.identityProps).toBeUndefined();
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/show?subject=did:ad:home',
    );
    expect(String(state.navigate.mock.calls[0][0])).not.toContain(
      'from_portal',
    );
  });

  it('keeps it when the portal hands over that same identity', async () => {
    const secret = btoa(
      JSON.stringify({
        privateKey: 'cHJpdmF0ZQ',
        subject: 'did:ad:agent:test',
      }),
    );
    await show(
      `?from_portal=true&email=new%40example.com#secret=${encodeURIComponent(secret)}`,
    );
    expect(screen.queryByText('Create identity')).toBeNull();
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/show?subject=did:ad:home',
    );
    expect(window.location.hash).toBe('');
  });

  it('resumes an invite instead of going home', async () => {
    await show('?from_portal=true&invite=tok');
    expect(screen.queryByText('Create identity')).toBeNull();
    expect(state.navigate).toHaveBeenCalledTimes(1);
    expect(String(state.navigate.mock.calls[0][0])).toContain('tok');
  });

  it('asks before another identity from the portal replaces it', async () => {
    const secret = btoa(
      JSON.stringify({ privateKey: 'cHJpdmF0ZQ', subject: 'atomic:agent:pub' }),
    );
    await show(
      `?from_portal=true&email=new%40example.com#secret=${encodeURIComponent(secret)}`,
    );
    expect(screen.queryByText('Create identity')).toBeNull();
    expect(
      screen.getByText('This secret is for a different account'),
    ).toBeTruthy();
    expect(state.navigate).not.toHaveBeenCalled();

    // Keeping it goes home as the held identity, nothing is created.
    fireEvent.click(screen.getByText('Stay signed in as did:ad:agent:test'));
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/show?subject=did:ad:home',
    );
    expect(state.identityProps).toBeUndefined();
    expect(logoutManagedSession).not.toHaveBeenCalled();
  });

  it('makes the portal identity only when asked to', async () => {
    const secret = btoa(
      JSON.stringify({ privateKey: 'cHJpdmF0ZQ', subject: 'atomic:agent:pub' }),
    );
    await show(
      `?from_portal=true&email=new%40example.com#secret=${encodeURIComponent(secret)}`,
    );
    fireEvent.click(screen.getByText('Use this secret and sign out'));
    expect(await screen.findByText('Create identity')).toBeTruthy();
    expect(state.identityProps?.presetKeys).toEqual({
      privateKey: 'cHJpdmF0ZQ',
      agentSubject: 'atomic:agent:pub',
    });
    expect(state.navigate).not.toHaveBeenCalled();
    expect(logoutManagedSession).not.toHaveBeenCalled();
  });
});

it('opens the identity made while signing up on the portal', async () => {
  state.agent = { subject: undefined };
  const secret = btoa(
    JSON.stringify({ privateKey: 'cHJpdmF0ZQ', subject: 'atomic:agent:pub' }),
  );
  await show(
    `?from_portal=true&email=new%40example.com#secret=${encodeURIComponent(secret)}`,
  );
  expect(state.identityProps?.presetKeys).toEqual({
    privateKey: 'cHJpdmF0ZQ',
    agentSubject: 'atomic:agent:pub',
  });
  // Saved and confirmed on the portal already.
  expect(state.identityProps?.verifySecret).toBe(false);
  // The secret does not stay in the address bar.
  expect(window.location.hash).toBe('');
});

it('does not hold signup on a first backup that hangs', async () => {
  state.agent = { subject: undefined };
  await show('?from_portal=true&email=new%40example.com');
  vi.mocked(ensureVaultBackup).mockReturnValue(new Promise(() => {}));
  vi.useFakeTimers();

  try {
    const done = vi.fn();
    const { onAfterCreate } = state.identityProps as {
      onAfterCreate: (drive: string) => Promise<void>;
    };
    void onAfterCreate('did:ad:newhome').then(done);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(ensureVaultBackup).toHaveBeenCalledWith(
      state.store,
      'did:ad:newhome',
    );
    expect(done).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('makes a new identity when the portal hands none over', async () => {
  state.agent = { subject: undefined };
  await show('?from_portal=true&email=new%40example.com');
  expect(state.identityProps?.presetKeys).toBeUndefined();
  expect(state.identityProps?.verifySecret).toBe(true);
});

it.each([true, false])(
  'returns passkey management to settings after unlock (local data: %s)',
  async hasData => {
    state.hasData = hasData;
    await show('?return_to=agent');
    await act(async () => {
      fireEvent.input(screen.getByLabelText('Agent secret'), {
        target: { value: 'test-secret' },
        inputType: 'insertText',
      });
    });
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/settings?section=account',
    );
    expect(state.restoreVault).not.toHaveBeenCalled();
  },
);

it('keeps the drive a visitor signed in from open', async () => {
  // A visitor on atomicdata.dev signs in from the account menu.
  state.agent = { subject: undefined };
  // The app's `setAgent` is the store's: the identity changes right away.
  state.setAgent.mockImplementation(agent => {
    state.agent = agent;
  });
  state.drive = 'https://node.example/drive/public';
  await show('?return_to=agent');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(state.navigate).toHaveBeenCalledWith('/app/settings?section=account');
  expect(state.setDrive).not.toHaveBeenCalled();
});

it('returns a drive link to that drive after secret sign-in', async () => {
  await show('?next=did%3Aad%3Ashared&return_to=agent');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(state.navigate).toHaveBeenCalledWith(
    '/app/show?subject=did:ad:shared',
  );
});

it('asks before leaving work behind, then brings it to the new home', async () => {
  state.prepareIdentitySwitch.mockImplementation(
    async (
      _store: unknown,
      _to: unknown,
      ask: (drives: string[]) => Promise<boolean>,
    ) => ((await ask(['did:ad:notes'])) ? 'brought' : 'left'),
  );
  await show('?next=did%3Aad%3Ashared');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(
    screen.getByText('Add your work from this browser to your account?'),
  ).toBeTruthy();
  // The card names what would come along.
  expect(screen.getByText('did:ad:notes')).toBeTruthy();
  expect(state.setAgent).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add to my account' }));
  });
  expect(state.applyBroughtAlong).toHaveBeenCalledWith(
    state.store,
    'did:ad:agent:test',
    'did:ad:shared',
  );
  expect(state.navigate).toHaveBeenCalledWith(
    '/app/show?subject=did:ad:shared',
  );
});

it('opens the drive a linked resource lives in, not the resource as a drive', async () => {
  await show('?next=did%3Aad%3Aarticle');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(state.setDrive).toHaveBeenCalledWith('did:ad:shared');
  expect(state.setDrive).not.toHaveBeenCalledWith('did:ad:article');
  expect(state.navigate).toHaveBeenCalledWith(
    '/app/show?subject=did:ad:article',
  );
});

const signInFromLink = async (query = '?next=did%3Aad%3Ashared') => {
  await show(query);
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
};

it('opens the link while the personal drive is still being written', async () => {
  const home = Promise.withResolvers<undefined>();
  state.store.ensurePrivateDrive.mockReturnValueOnce(home.promise);
  await signInFromLink();
  expect(state.navigate).toHaveBeenCalledWith(
    '/app/show?subject=did:ad:shared',
  );

  await act(async () => home.resolve(undefined));
  // The drive of a link can be somebody else's.
  expect(ensureVaultBackup).not.toHaveBeenCalled();
  expect(state.store.ensurePrivateDrive).toHaveBeenCalledOnce();
  expect(state.navigate).toHaveBeenCalledOnce();
});

it('backs up its own drive once the personal drive is written', async () => {
  const home = Promise.withResolvers<undefined>();
  state.store.ensurePrivateDrive.mockReturnValueOnce(home.promise);
  await signInFromLink('?step=signin');
  expect(ensureVaultBackup).not.toHaveBeenCalled();

  await act(async () => home.resolve(undefined));
  expect(ensureVaultBackup).toHaveBeenCalledOnce();
});

it('backs nothing up when someone else signed in meanwhile', async () => {
  const home = Promise.withResolvers<undefined>();
  state.store.ensurePrivateDrive.mockReturnValueOnce(home.promise);
  await signInFromLink('?step=signin');
  state.agent = { subject: 'did:ad:agent:other' };
  await act(async () => home.resolve(undefined));
  expect(ensureVaultBackup).not.toHaveBeenCalled();
});

it('stays on the opened link when the personal drive cannot be written', async () => {
  const failure = new Error('save failed');
  state.store.ensurePrivateDrive.mockRejectedValueOnce(failure);
  await signInFromLink();
  expect(state.navigate).toHaveBeenCalledOnce();
  expect(screen.queryByText('Connect device')).toBeNull();
  expect(state.store.notifyError).toHaveBeenCalledWith(
    expect.objectContaining({ cause: failure }),
  );
});

it('reports no failure about the personal drive that just opened', async () => {
  state.store.notifyError.mockClear();
  state.store.ensurePrivateDrive.mockRejectedValueOnce(new Error('offline'));
  await signInFromLink('?step=signin');
  expect(state.navigate).toHaveBeenCalledOnce();
  expect(state.store.notifyError).not.toHaveBeenCalled();
});

it('waits for the personal drive before listing what was brought along', async () => {
  state.prepareIdentitySwitch.mockResolvedValue('brought');
  const home = Promise.withResolvers<undefined>();
  state.store.ensurePrivateDrive.mockReturnValueOnce(home.promise);
  await signInFromLink();
  expect(state.applyBroughtAlong).not.toHaveBeenCalled();
  expect(state.navigate).not.toHaveBeenCalled();

  await act(async () => home.resolve(undefined));
  expect(state.applyBroughtAlong).toHaveBeenCalledOnce();
  expect(state.navigate).toHaveBeenCalledOnce();
});

it('keeps an unreadable foreign workspace on the recovery step', async () => {
  state.hasData = false;
  await show('?next=did%3Aad%3Aforeign');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(state.navigate).not.toHaveBeenCalled();
  expect(screen.getByText('Connect device')).toBeTruthy();
});

it('ignores arbitrary return destinations', async () => {
  await show('?step=signin&return_to=https%3A%2F%2Fother.example');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:home');
});

it('resumes an invitation instead of settings after unlock', async () => {
  await show('?invite=invitation-token&return_to=agent');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(state.navigate).toHaveBeenCalledWith(
    expect.stringContaining('/app/invite'),
  );
});

it('points to the device that holds the identity when the account has no backup', async () => {
  state.account = { email: 'new@example.com' };
  state.agent = undefined as never;
  await show('?step=signin');

  expect(await screen.findByText('Continue where you started')).toBeTruthy();
  expect(
    screen.getByText(/new@example.com has no identity on this device/),
  ).toBeTruthy();
  // The secret is a secondary way in, behind a disclosure.
  expect(screen.getByText('I have my secret')).toBeTruthy();
  expect(state.navigate).not.toHaveBeenCalled();
});

it('offers the kept account when its identity is on this device after all', async () => {
  state.account = { email: 'new@example.com' };
  state.agent = undefined as never;
  state.kept = [
    {
      subject: 'did:ad:agent:kept',
      details: { name: 'Work', address: 'new@example.com' },
    },
  ];
  await show('?step=signin');

  expect(await screen.findByTitle('Switch to Work')).toBeTruthy();
  expect(screen.queryByText('Continue where you started')).toBeNull();
});

it('says why when it could not look for a backup', async () => {
  state.account = { email: 'new@example.com' };
  state.agent = undefined as never;
  state.recovery.mockRejectedValue(new Error('Too many requests'));
  await show('?step=signin');

  expect(await screen.findByText(/Too many requests/)).toBeTruthy();
  expect(screen.queryByText(/has no identity on this device/)).toBeNull();
});

it('goes into the app when the account has no backup but this browser holds an identity', async () => {
  state.account = { email: 'new@example.com' };
  await show('?step=signin');

  await waitFor(() =>
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/show?subject=did:ad:home',
    ),
  );
});

describe('a plain sign-in link in a browser that holds an identity', () => {
  const backupOf = (agent: string) => ({
    owner_email: 'new@example.com',
    agent_subject: agent,
    format_version: 2,
  });

  it('goes into the app when it is the account’s own, without the form', async () => {
    state.account = { email: 'new@example.com' };
    const backup = Promise.withResolvers<unknown>();
    state.recovery.mockReturnValue(backup.promise);
    await show('?step=signin&email=new%40example.com');
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.queryByLabelText('Agent secret')).toBeNull();

    await act(async () => backup.resolve(backupOf('did:ad:agent:test')));
    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/show?subject=did:ad:home',
    );
    expect(screen.queryByLabelText('Agent secret')).toBeNull();
  });

  // Where the reconcile gate sends it: going back would bounce between them.
  it('keeps the form when the account has another identity', async () => {
    state.account = { email: 'new@example.com' };
    state.recovery.mockResolvedValue(backupOf('did:ad:agent:account'));
    await show('?step=signin');
    expect(await screen.findByLabelText('Agent secret')).toBeTruthy();
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it('keeps the form without an account session', async () => {
    await show('?step=signin');
    expect(await screen.findByLabelText('Agent secret')).toBeTruthy();
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it.each(['invite=tok', 'next=did%3Aad%3Ashared', 'return_to=agent'])(
    'leaves a link with %s to its own flow',
    async query => {
      state.account = { email: 'new@example.com' };
      state.recovery.mockResolvedValue(backupOf('did:ad:agent:test'));
      await show(`?step=signin&${query}`);
      expect(await screen.findByLabelText('Agent secret')).toBeTruthy();
      expect(state.navigate).not.toHaveBeenCalled();
    },
  );

  it('shows the form when the account service never answers', async () => {
    vi.useFakeTimers();

    try {
      state.recovery.mockReturnValue(new Promise(() => {}));
      await show('?step=signin');
      expect(screen.queryByLabelText('Agent secret')).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(8_000));
      expect(screen.getByLabelText('Agent secret')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('keeps the form for a drive link, even with an identity here', async () => {
  state.account = { email: 'new@example.com' };
  await show('?next=did%3Aad%3Ashared');

  expect(await screen.findByLabelText('Agent secret')).toBeTruthy();
  expect(state.navigate).not.toHaveBeenCalled();
});

it('lets an invitee with nothing to restore create an account', async () => {
  state.account = { email: 'new@example.com' };
  await show('?invite=invitation-token&email=new%40example.com');
  const assign = vi.fn();
  vi.stubGlobal('location', { href: window.location.href, assign });
  fireEvent.click(
    screen.getByRole('button', { name: 'Create account and accept' }),
  );
  const target = new URL(assign.mock.calls[0][0]);
  expect(target.pathname).toBe('/app/welcome');
  expect(target.searchParams.get('invite')).toBe('invitation-token');
  expect(target.searchParams.get('from_portal')).toBe('true');
  expect(target.searchParams.get('email')).toBe('new@example.com');
});

async function signInOnDesktop() {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  state.connectHosted.mockResolvedValue(false);
  await show('?step=signin');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
}

describe('a home on a server this device does not know', () => {
  const FOUND = 'https://found.example';
  const setDriveServer = vi.fn();
  const setServerUrl = vi.fn();

  /** The real lookup, with a stand-in for the network. */
  beforeEach(async () => {
    localStorage.clear();
    setDriveServer.mockClear();
    setServerUrl.mockClear();
    const { discoverHomeServerForApp } = await vi.importActual<
      typeof import('../../helpers/discoverHomeServer')
    >('../../helpers/discoverHomeServer');
    state.connectHosted.mockResolvedValue(false);
    state.hasData = false;
    state.discover.mockImplementation((_, drive, setBaseURL, _has, options) =>
      discoverHomeServerForApp(
        {
          ...state.store,
          getAgent: () => state.agent as Agent,
          getKnownDriveServer: () => undefined,
          setDriveServer,
          setServerUrl,
          waitForServerConnected: async () => true,
          resources: new Map(),
          normalizeSubject: (subject: string) => subject,
          getClientDb: () => undefined,
        },
        drive,
        setBaseURL,
        async () => state.hasData,
        options,
        {
          resolveOrigins: async () => [FOUND],
          verifyGenesis: async () => true,
        },
      ),
    );
  });
  afterEach(() => {
    act(() => currentDriveServerQuestion()?.answer('gone'));
    localStorage.clear();
  });

  const signIn = async () => {
    await show('?step=signin');
    await act(async () => {
      fireEvent.input(screen.getByLabelText('Agent secret'), {
        target: { value: 'test-secret' },
        inputType: 'insertText',
      });
    });
  };

  const question = () =>
    waitFor(() => {
      expect(currentDriveServerQuestion()).toBeDefined();

      return currentDriveServerQuestion()!;
    });

  const nothingSet = () => {
    expect(setDriveServer).not.toHaveBeenCalled();
    expect(setServerUrl).not.toHaveBeenCalled();
    expect(state.setBaseURL).not.toHaveBeenCalled();
    expect(serverURLStorage.getKnownServers()).toEqual([]);
  };

  it('opens there after a yes, and changes nothing before it', async () => {
    await signIn();
    const asked = await question();
    nothingSet();
    expect(state.restoreVault).not.toHaveBeenCalled();
    expect(state.navigate).not.toHaveBeenCalled();

    state.hasData = true;
    await act(async () => asked.answer('yes'));
    expect(setDriveServer).toHaveBeenCalledWith('did:ad:home', FOUND);
    expect(setServerUrl).toHaveBeenCalledWith(FOUND);
    await waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith(
        '/app/show?subject=did:ad:home',
      ),
    );
  });

  it('goes on to Cloud Vault and the other device after a no, and asks again at the next sign-in only', async () => {
    state.restoreVault.mockResolvedValue({
      status: 'failed',
      error: new Error('offline'),
    });
    await signIn();
    const first = await question();
    await act(async () => first.answer('no'));
    expect(await screen.findByText('Connect device')).toBeTruthy();
    expect(state.restoreVault).toHaveBeenCalled();
    nothingSet();

    // Trying the same sign-in once more is no new answer.
    await act(async () => fireEvent.click(screen.getByText('Connect device')));
    expect(await screen.findByText('Connect device')).toBeTruthy();
    expect(state.discover).toHaveBeenCalledTimes(2);
    expect(currentDriveServerQuestion()).toBeUndefined();

    cleanup();
    await signIn();
    expect((await question()).question.found).toBe(FOUND);
  });

  it('makes no empty drive after a no, also without a backup', async () => {
    state.accountReady.mockResolvedValue('unlinked');
    await signIn();
    await act(async () => currentDriveServerQuestion()!.answer('no'));
    expect(await screen.findByText('Connect device')).toBeTruthy();
    expect(state.restoreVault).toHaveBeenCalled();
    expect(state.store.ensurePrivateDrive).not.toHaveBeenCalled();
  });

  it('ends the question when the person leaves', async () => {
    await signIn();
    const asked = await question();
    cleanup();
    expect(currentDriveServerQuestion()).toBeUndefined();
    await act(async () => asked.answer('yes'));
    nothingSet();
    expect(
      serverURLStorage.getDeclined('did:ad:agent:test', 'did:ad:home'),
    ).toEqual([]);
  });

  it('does not connect on a yes once someone else is signed in', async () => {
    await signIn();
    const asked = await question();
    state.agent = { subject: 'did:ad:agent:other' };
    await act(async () => asked.answer('yes'));
    nothingSet();
    expect(state.navigate).not.toHaveBeenCalled();
  });
});

it('waits for the desktop account and opens its host before attempting a Vault restore', async () => {
  state.hasData = false;
  const pending = Promise.withResolvers<string>();
  state.accountReady.mockReturnValueOnce(pending.promise);
  state.connectHosted.mockImplementationOnce(async () => {
    state.hasData = true;

    return true;
  });
  await signInOnDesktop();
  expect(state.connectHosted).not.toHaveBeenCalled();
  await act(async () => pending.resolve('signed-in'));
  expect(state.connectHosted).toHaveBeenCalledOnce();
  expect(state.restoreVault).not.toHaveBeenCalled();
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:home');
});

it('keeps an unreadable hosted drive out of local provisioning and allows retry', async () => {
  state.hasData = false;
  state.connectHosted.mockResolvedValueOnce(true);
  await signInOnDesktop();
  expect(state.store.ensurePrivateDrive).not.toHaveBeenCalled();
  expect(state.restoreVault).not.toHaveBeenCalled();
  state.hasData = true;
  await act(async () => fireEvent.click(screen.getByText('Connect device')));
  expect(state.prepareIdentitySwitch).toHaveBeenCalledOnce();
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:home');
});

it('resumes when a late desktop account answer arrives without a second secret', async () => {
  vi.useFakeTimers();

  try {
    state.hasData = false;
    const pending = Promise.withResolvers<string>();
    state.accountReady.mockReturnValueOnce(pending.promise);
    await signInOnDesktop();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(screen.getByText('Connect device')).toBeTruthy();
    state.connectHosted.mockImplementationOnce(async () => {
      state.hasData = true;

      return true;
    });
    await act(async () => pending.resolve('signed-in'));
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/show?subject=did:ad:home',
    );
    expect(state.prepareIdentitySwitch).toHaveBeenCalledOnce();
    expect(state.restoreVault).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('leaves a restore in the recovery step alone when the account answers late', async () => {
  vi.useFakeTimers();

  try {
    state.hasData = false;
    const pending = Promise.withResolvers<string>();
    state.accountReady.mockReturnValueOnce(pending.promise);
    await signInOnDesktop();
    await act(() => vi.advanceTimersByTimeAsync(8_000));
    fireEvent.click(screen.getByText('Restore starts'));
    await act(async () => pending.resolve('signed-in'));
    expect(screen.getByText('Connect device')).toBeTruthy();
    expect(state.restoreVault).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('finishes signing in when the missing drive arrives in the recovery step', async () => {
  state.hasData = false;
  state.restoreVault.mockResolvedValue({
    status: 'failed',
    error: new Error('Vault is temporarily unreachable'),
  });
  await signInOnDesktop();
  expect(ensureVaultBackup).not.toHaveBeenCalled();
  // `hasData` stays false: a slow server must not send the drive back here.
  await act(async () => fireEvent.click(screen.getByText('Home arrives')));
  expect(state.restoreVault).toHaveBeenCalledOnce();
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:home');
  expect(state.store.ensurePrivateDrive).toHaveBeenCalledOnce();
  expect(ensureVaultBackup).toHaveBeenCalledWith(state.store, 'did:ad:home');
  expect(state.prepareIdentitySwitch).toHaveBeenCalledOnce();
});

it('opens another restored drive without looking for the home again', async () => {
  state.hasData = false;
  state.restoreVault.mockResolvedValue({
    status: 'no-backup',
    reason: 'drive is not backed up',
    otherBackupAvailable: true,
  });
  await signInOnDesktop();
  await act(async () => fireEvent.click(screen.getByText('Other arrives')));
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:other');
  expect(state.restoreVault).toHaveBeenCalledOnce();
});

describe('a slow Cloud Vault restore', () => {
  type Report = (fraction: number) => void;
  let report: Report;
  let finish: (outcome: unknown) => void;

  beforeEach(async () => {
    vi.useFakeTimers();
    state.hasData = false;
    state.restoreVault.mockImplementationOnce(
      (_store, _drive, _deps, onProgress: Report) => {
        report = onProgress;

        return new Promise(resolve => {
          finish = resolve;
        });
      },
    );
    await signInOnDesktop();
  });
  afterEach(() => void vi.useRealTimers());

  it('shows its progress and is not cut off while it advances', async () => {
    for (const fraction of [0.1, 0.2, 0.3]) {
      await act(() => vi.advanceTimersByTimeAsync(44_000));
      await act(async () => report(fraction));
    }

    await act(() => vi.advanceTimersByTimeAsync(170_000));
    expect(screen.getByRole('progressbar').getAttribute('value')).toBe('30');
    expect(screen.queryByText('Connect device')).toBeNull();

    state.restoreListed.mockResolvedValueOnce([]);
    state.hasData = true;
    await act(async () => finish({ status: 'restored', outcome: {} }));
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/show?subject=did:ad:home',
    );
  });

  it('falls through when it never starts', async () => {
    await act(() => vi.advanceTimersByTimeAsync(45_000));
    expect(screen.getByText('Connect device')).toBeTruthy();
  });

  it('falls through when it stalls', async () => {
    await act(async () => report(0.5));
    await act(() => vi.advanceTimersByTimeAsync(180_000));
    expect(screen.getByText('Connect device')).toBeTruthy();
  });
});

it('waits for the account before checking Vault on an empty desktop', async () => {
  state.hasData = false;
  let ready!: () => void;
  state.accountReady.mockReturnValueOnce(
    new Promise(resolve => {
      ready = () => resolve('signed-in');
    }),
  );
  state.restoreVault.mockImplementationOnce(async () => {
    state.hasData = true;

    return { status: 'restored', outcome: { resourcesRestored: 3 } };
  });
  state.restoreListed.mockResolvedValueOnce([]);

  await signInOnDesktop();
  expect(state.accountReady).toHaveBeenCalledOnce();
  expect(state.restoreVault).not.toHaveBeenCalled();
  expect(state.store.ensurePrivateDrive).not.toHaveBeenCalled();
  expect(state.navigate).not.toHaveBeenCalled();

  await act(async () => ready());
  expect(state.restoreVault).toHaveBeenCalledOnce();
  expect(state.nudge).not.toHaveBeenCalled();
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:home');
});

it.each(['signed-out', 'unavailable'])(
  'opens the server that the record names on an empty desktop, after the backup (account %s)',
  async account => {
    state.hasData = false;
    state.accountReady.mockResolvedValue(account);
    state.connectRecorded.mockImplementationOnce(async () => {
      expect(state.restoreVault).toHaveBeenCalledTimes(
        account === 'unavailable' ? 0 : 1,
      );
      state.hasData = true;

      return true;
    });
    await signInOnDesktop();
    expect(state.connectRecorded).toHaveBeenCalledWith(
      state.store,
      'did:ad:home',
      expect.objectContaining({ askAgain: true }),
    );
    expect(state.nudge).not.toHaveBeenCalled();
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/show?subject=did:ad:home',
    );
  },
);

it('does not ask again on "Try again" after a no', async () => {
  state.hasData = false;
  state.accountReady.mockResolvedValue('unavailable');
  await signInOnDesktop();
  expect(state.store.ensurePrivateDrive).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByText('Connect device')));
  expect(
    state.connectRecorded.mock.calls.map(([, , options]) => options.askAgain),
  ).toEqual([true, false]);
});

it('opens an existing local home without waiting for the account', async () => {
  state.accountReady.mockReturnValueOnce(new Promise(() => {}));
  await signInOnDesktop();
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:home');
  expect(state.restoreVault).not.toHaveBeenCalled();
});

it('stays on the server they sign in on, also after one drive brought the app there', async () => {
  const here = state.store.getServerUrl();
  serverURLStorage.setBefore(here, 'https://earlier.example');
  await signInOnDesktop();
  expect(serverURLStorage.getBefore(here)).toBeUndefined();
});

it('offers recovery when the account check times out without creating a home', async () => {
  state.hasData = false;
  state.accountReady.mockReturnValueOnce(new Promise(() => {}));
  vi.useFakeTimers();

  try {
    await signInOnDesktop();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(state.restoreVault).not.toHaveBeenCalled();
    expect(state.store.ensurePrivateDrive).not.toHaveBeenCalled();
    expect(screen.getByText('Connect device')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['unavailable', 'signed-in'])(
  'keeps recovery available when there is no session after %s',
  async result => {
    state.hasData = false;
    state.accountReady.mockResolvedValueOnce(result);
    state.restoreVault.mockResolvedValue({
      status: 'no-backup',
      reason: 'no account session',
    });
    await signInOnDesktop();
    expect(state.store.ensurePrivateDrive).not.toHaveBeenCalled();
    expect(state.navigate).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Agent secret')).toBeNull();
    expect(screen.getByText('Connect device')).toBeTruthy();
  },
);

it('keeps the identity unlocked when saving the home fails', async () => {
  state.hasData = false;
  state.accountReady.mockResolvedValueOnce('unlinked');
  state.store.ensurePrivateDrive.mockRejectedValueOnce(
    new Error('save failed'),
  );
  await signInOnDesktop();
  expect(state.store.ensurePrivateDrive).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText('Agent secret')).toBeNull();
  expect(screen.getByText('Connect device')).toBeTruthy();
});

it('opens its own home without requiring another device', async () => {
  state.accountReady.mockResolvedValueOnce('unlinked');
  state.hasData = false;
  await show('?step=signin');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(state.store.ensurePrivateDrive).toHaveBeenCalledWith(
    "Robin's Drive",
    expect.objectContaining({ unhosted: false }),
  );
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:home');
  expect(screen.queryByText('Connect device')).toBeNull();
});

it.each([
  { status: 'failed', error: new Error('Vault is temporarily unreachable') },
  {
    status: 'no-backup',
    reason: 'drive is not backed up',
    otherBackupAvailable: true,
  },
])('offers workspace recovery after a $status outcome', async outcome => {
  state.hasData = false;
  state.restoreVault.mockResolvedValue(outcome);

  await show('?step=signin');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });

  expect(state.store.ensurePrivateDrive).not.toHaveBeenCalled();
  expect(screen.getByText('Connect device')).toBeTruthy();
});

it('brings the drives the restored home lists along before opening it', async () => {
  state.hasData = false;
  state.restoreVault.mockImplementation(async () => {
    state.hasData = true;

    return { status: 'restored', outcome: { resourcesRestored: 3 } };
  });
  state.restoreListed.mockImplementation(async () => {
    expect(state.navigate).not.toHaveBeenCalled();

    return [];
  });
  await show('?step=signin');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(state.restoreListed).toHaveBeenCalledWith(
    expect.anything(),
    'did:ad:home',
  );
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:home');
});

it('restores no listed drives when the home itself did not come back', async () => {
  state.hasData = false;
  await show('?step=signin');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(state.restoreListed).not.toHaveBeenCalled();
});

const pasteOtherAgentsSecret = async () => {
  state.account = { email: 'joep@ontola.io' };
  state.identity = { status: 'linked', agent: 'did:ad:agent:account' };
  await show('?return_to=agent');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
};

it('asks before a secret for another agent replaces the account', async () => {
  await pasteOtherAgentsSecret();
  expect(
    screen.getByRole('heading', {
      name: 'This secret is for a different account',
    }),
  ).toBeTruthy();
  expect(screen.getByText('did:ad:agent:account')).toBeTruthy();
  expect(screen.getByText('did:ad:agent:test')).toBeTruthy();
  expect(logoutManagedSession).not.toHaveBeenCalled();
  expect(state.setAgent).not.toHaveBeenCalled();

  fireEvent.click(
    screen.getByRole('button', { name: 'Stay signed in as joep@ontola.io' }),
  );
  expect(screen.getByLabelText('Agent secret')).toBeTruthy();
  expect(logoutManagedSession).not.toHaveBeenCalled();
  expect(state.setAgent).not.toHaveBeenCalled();
});

it('signs out of the account only once the user picks the secret', async () => {
  await pasteOtherAgentsSecret();
  await act(async () => {
    fireEvent.click(
      screen.getByRole('button', { name: 'Use this secret and sign out' }),
    );
  });
  expect(logoutManagedSession).toHaveBeenCalledTimes(1);
  expect(state.setAgent).toHaveBeenCalled();
  expect(state.navigate).toHaveBeenCalledWith('/app/settings?section=account');
});

it('signs in without asking when the secret is the account agent', async () => {
  state.account = { email: 'joep@ontola.io' };
  state.identity = { status: 'linked', agent: 'did:ad:agent:test' };
  await show('?return_to=agent');
  await act(async () => {
    fireEvent.input(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
      inputType: 'insertText',
    });
  });
  expect(logoutManagedSession).not.toHaveBeenCalled();
  expect(state.navigate).toHaveBeenCalledWith('/app/settings?section=account');
});
