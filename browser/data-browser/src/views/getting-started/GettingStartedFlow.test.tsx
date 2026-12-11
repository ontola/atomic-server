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
  portal: 'https://portal.example',
  hosted: false,
  unavailable: false,
  fetchManagedInfo: vi.fn(),
  startLocalIdentity: vi.fn(),
  newAgentResource: { subject: 'did:ad:agent:new', get: vi.fn() },
  preloadEditor: vi.fn(async () => {}),
  startWelcomeDrive: vi.fn(),
  nudge: vi.fn(),
  navigate: vi.fn(),
  setAgent: vi.fn(),
  setDrive: vi.fn(),
  setServer: vi.fn(),
  recovery: vi.fn(),
  account: null as { email: string } | null,
  hasData: true,
  agent: { subject: 'did:ad:agent:test' } as { subject: string | undefined },
  agentName: 'Robin' as string | undefined,
  store: {
    ensurePrivateDrive: vi.fn(async () => undefined),
    getServerUrl: () => 'https://node.example',
    getAgent: () => state.agent,
    getDrive: () => 'did:ad:home',
    privateDriveSubject: async () => 'did:ad:home',
    // The home is titled after its owner, which means reading the Agent. The
    // literal subject is `core.properties.name`; this block is hoisted above
    // the imports, so it cannot say so by name.
    getResource: async (subject: string) => ({
      get: (prop: string) =>
        subject === state.agent.subject &&
        prop === 'https://atomicdata.dev/properties/name'
          ? state.agentName
          : undefined,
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
vi.mock('../../chunks/RTE/LazyCollaborativeEditor', () => ({
  LazyCollaborativeEditor: { preload: state.preloadEditor },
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
    setBaseURL: vi.fn(),
  }),
}));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => state.navigate,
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
  endAccountSession: () => logoutManagedSession(),
}));
vi.mock('../../helpers/managed/cloudSync', () => ({
  getAccountServiceUrl: () => state.portal,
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
  fetchManagedInfo: state.fetchManagedInfo,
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
  secretAccountConflict: (
    stored: { owner_email: string; agent_subject: string } | null,
    secretAgent: string,
  ) =>
    stored && stored.agent_subject !== secretAgent
      ? {
          email: stored.owner_email,
          accountAgent: stored.agent_subject,
          secretAgent,
        }
      : null,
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
  connectHostedDrive: async () => true,
  shortDid: (subject: string) => subject,
}));
vi.mock('../../helpers/discoverHomeServer', () => ({
  discoverHomeServerForApp: async () => false,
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
  ConnectDeviceStep: () => <div>Connect device</div>,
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
  CardTitle: 'h1',
  CardSubtitle: 'p',
  CardError: 'p',
  CtaButton: ({
    children,
    onClick,
    disabled,
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  OnboardingWrap: 'div',
  OnboardingCard: 'div',
  FooterBar: 'div',
  BackLabel: 'span',
}));
import { GettingStartedFlow } from './GettingStartedFlow';
import { logoutManagedSession } from '../../helpers/managed';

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
  state.fetchManagedInfo.mockResolvedValue(null);
  state.portal = 'https://portal.example';
  state.hosted = false;
  state.unavailable = false;
  state.startLocalIdentity.mockResolvedValue({
    agent: { subject: 'did:ad:agent:new' },
    agentResource: state.newAgentResource,
    drive: 'did:ad:newhome',
  });
  state.startWelcomeDrive.mockResolvedValue({
    drive: 'did:ad:welcome',
    landing: 'did:ad:welcomedoc',
  });
  state.recovery.mockResolvedValue(null);
  state.account = null;
  state.agent = { subject: 'did:ad:agent:test' };
  state.hasData = true;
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

it('opens sign-in while the node is still checking whether it accepts new drives', async () => {
  state.fetchManagedInfo.mockImplementationOnce(() => new Promise(() => {}));
  await show();
  expect(screen.queryByRole('button', { name: 'Get started' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByLabelText('Agent secret')).toBeTruthy();
});

it('can retry a stalled node without offering new accounts on an owned server', async () => {
  vi.useFakeTimers();

  try {
    state.unavailable = true;
    state.fetchManagedInfo.mockImplementationOnce(
      (_url, signal: AbortSignal) =>
        new Promise(resolve =>
          signal.addEventListener('abort', () => resolve(null)),
        ),
    );
    await show();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.queryByRole('button', { name: 'Get started' })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    });
    expect(state.fetchManagedInfo).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Get started' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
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
  state.preloadEditor.mockReturnValueOnce(new Promise<void>(() => {}));
  await show();
  expect(state.preloadEditor).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
  });
  expect(state.preloadEditor).toHaveBeenCalledTimes(1);
  expect(state.preloadEditor.mock.invocationCallOrder[0]).toBeLessThan(
    state.startLocalIdentity.mock.invocationCallOrder[0],
  );
  expect(state.startLocalIdentity).toHaveBeenCalledWith(state.store);
  expect(state.setAgent).toHaveBeenCalledWith({ subject: 'did:ad:agent:new' });
  expect(state.startWelcomeDrive).toHaveBeenCalledWith(
    state.store,
    'did:ad:newhome',
    state.newAgentResource,
  );
  expect(state.setDrive).toHaveBeenCalledWith('did:ad:welcome');
  expect(state.navigate).toHaveBeenCalledWith(
    '/app/show?subject=did:ad:welcomedoc',
  );
  expect(state.nudge).not.toHaveBeenCalled();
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

it('opens settings requests directly at unlock', async () => {
  await show('?return_to=agent');
  expect(screen.getByLabelText('Agent secret')).toBeTruthy();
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
      fireEvent.change(screen.getByLabelText('Agent secret'), {
        target: { value: 'test-secret' },
      });
    });
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/settings?section=account',
    );
    expect(state.restoreVault).not.toHaveBeenCalled();
  },
);

it('returns a drive link to that drive after secret sign-in', async () => {
  await show('?next=did%3Aad%3Ashared&return_to=agent');
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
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
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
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

it('keeps an unreadable foreign workspace on the recovery step', async () => {
  state.hasData = false;
  await show('?next=did%3Aad%3Aforeign');
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
    });
  });
  expect(state.navigate).not.toHaveBeenCalled();
  expect(screen.getByText('Connect device')).toBeTruthy();
});

it('ignores arbitrary return destinations', async () => {
  await show('?step=signin&return_to=https%3A%2F%2Fother.example');
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
    });
  });
  expect(state.navigate).toHaveBeenCalledWith('/app/show?subject=did:ad:home');
});

it('resumes an invitation instead of settings after unlock', async () => {
  await show('?invite=invitation-token&return_to=agent');
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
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

it('goes into the app when the account has no backup but this browser holds an identity', async () => {
  state.account = { email: 'new@example.com' };
  await show('?step=signin');

  await waitFor(() =>
    expect(state.navigate).toHaveBeenCalledWith(
      '/app/show?subject=did:ad:home',
    ),
  );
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

it('opens its own home without requiring another device', async () => {
  state.hasData = false;
  await show('?step=signin');
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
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
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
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
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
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
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
    });
  });
  expect(state.restoreListed).not.toHaveBeenCalled();
});

const pasteOtherAgentsSecret = async () => {
  state.account = { email: 'joep@ontola.io' };
  state.recovery.mockResolvedValue({
    owner_email: 'joep@ontola.io',
    agent_subject: 'did:ad:agent:account',
  });
  await show('?return_to=agent');
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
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
  state.recovery.mockResolvedValue({
    owner_email: 'joep@ontola.io',
    agent_subject: 'did:ad:agent:test',
  });
  await show('?return_to=agent');
  await act(async () => {
    fireEvent.change(screen.getByLabelText('Agent secret'), {
      target: { value: 'test-secret' },
    });
  });
  expect(logoutManagedSession).not.toHaveBeenCalled();
  expect(state.navigate).toHaveBeenCalledWith('/app/settings?section=account');
});
