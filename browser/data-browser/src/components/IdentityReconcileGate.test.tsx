// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IdentityReconcileResult } from '../helpers/managed/reconcile';

const state = vi.hoisted(() => ({
  drive: 'did:ad:drive',
  home: 'did:ad:home' as string | undefined,
  agent: { subject: 'did:ad:agent:old' },
  pathname: '/app/show',
  navigate: vi.fn(),
  setServer: vi.fn(),
  evaluate: vi.fn(),
  workspace: vi.fn(),
  handOver: vi.fn(),
  applyPending: vi.fn(),
  capture: vi.fn(),
  stage: vi.fn(),
  importCarried: vi.fn(),
  server: vi.fn(),
  sync: vi.fn(),
  link: vi.fn(),
  backup: vi.fn(),
  personalVault: vi.fn(),
  message: vi.fn(),
  binding: vi.fn(),
  archive: vi.fn(),
  vault: vi.fn(),
  guest: true,
  kept: [] as { subject: string }[],
  switchTo: vi.fn(),
}));
const store = {
  getAgent: () => ({ ...state.agent, privateDrive: state.home }),
  getServerUrl: () => 'https://node.example',
  getDrive: () => state.drive,
  getKnownDriveServer: vi.fn(),
  setServerUrl: state.setServer,
  setDriveServer: vi.fn(),
  // A guest's own subject is registered as unhosted.
  isUnhostedDrive: (subject: string) =>
    state.guest && subject === 'did:ad:agent:old',
};
vi.mock('@tomic/react', () => ({
  useStore: () => store,
  useDrive: () => [state.drive],
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: state.agent, setServer: state.setServer }),
}));
vi.mock('./DriveServerQuestion/DriveServerQuestionHost', () => ({
  DriveServerQuestionHost: () => null,
}));
vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: state.pathname }),
  useNavigate: () => state.navigate,
}));
vi.mock('../helpers/managed', async () => ({
  needsIdentityChoice: (
    await vi.importActual<typeof import('../helpers/managed/reconcile')>(
      '../helpers/managed/reconcile',
    )
  ).needsIdentityChoice,
  evaluateIdentityReconciliation: state.evaluate,
  localAgentWorkspace: state.workspace,
  evaluateServerReconciliation: state.server,
  findRefusedDrive: vi.fn(),
  syncDeviceDirectory: state.sync,
  linkAgentToAccount: state.link,
  writeManagedAccountBinding: state.binding,
  clearManagedAccountBinding: vi.fn(),
  logoutManagedSession: vi.fn(),
  PRODUCT_NAME: 'Atomic',
  sameAgent: (a: string, b: string) =>
    a.replace(/^did:ad:/, 'atomic:') === b.replace(/^did:ad:/, 'atomic:'),
}));
vi.mock('../helpers/managed/recovery', () => ({
  ensureAccountBackup: state.backup,
}));
vi.mock('../helpers/managed/vaultAutoBackup', () => ({
  backUpOwnDrives: state.vault,
  ensureVaultBackup: state.personalVault,
}));
vi.mock('../helpers/managed/driveHandover', () => ({
  handOverDrives: state.handOver,
  applyPendingDriveHandover: state.applyPending,
}));
vi.mock('../helpers/managed/driveCarryOver', () => ({
  stageDriveCarryOver: state.stage,
  importDriveCarryOver: state.importCarried,
}));
vi.mock('../hooks/useKeptAccounts', () => ({
  useKeptAccounts: () => ({ accounts: state.kept, switchTo: state.switchTo }),
}));
vi.mock('../helpers/clientDbMode', () => ({ isClientDbEnabled: () => true }));
vi.mock('../helpers/agentStorage', () => ({
  archiveStoredAgent: state.archive,
}));
vi.mock('@sentry/react', () => ({
  captureException: state.capture,
  captureMessage: state.message,
}));
vi.mock('./Button', () => ({ Button: 'button' }));
vi.mock('./Row', () => ({ Column: 'div' }));
vi.mock('../views/getting-started/chrome', () => ({
  ErrorText: 'p',
  Subtitle: 'p',
  Title: 'h1',
  Page: 'div',
  Shell: 'div',
}));
import { IdentityReconcileGate } from './IdentityReconcileGate';

const mismatch: IdentityReconcileResult = {
  ok: false,
  issue: {
    reason: 'recovery_agent',
    localAgentSubject: 'did:ad:agent:old',
    expectedAgentSubject: 'did:ad:agent:account',
    managedAccountEmail: 'a@example.com',
  },
};
const view = () => (
  <IdentityReconcileGate>
    <div>Workspace</div>
  </IdentityReconcileGate>
);
beforeEach(() => {
  vi.clearAllMocks();
  state.drive = 'did:ad:drive';
  state.home = 'did:ad:home';
  state.agent = { subject: 'did:ad:agent:old' };
  state.pathname = '/app/show';
  state.guest = true;
  state.kept = [];
  state.archive.mockResolvedValue(undefined);
  state.link.mockResolvedValue('linked');
  state.backup.mockResolvedValue('saved');
  state.personalVault.mockResolvedValue({ status: 'skipped', reason: 'test' });
  state.vault.mockResolvedValue([]);
  state.evaluate.mockResolvedValue({ ok: true, managedAccount: null });
  state.workspace.mockResolvedValue('none');
  state.handOver.mockResolvedValue({
    agent: 'did:ad:agent:account',
    drives: [],
  });
  state.applyPending.mockResolvedValue(false);
  state.server.mockResolvedValue({ ok: true });
});
afterEach(cleanup);

it('ignores a mismatch that finishes after a newer secret sign-in', async () => {
  const old = Promise.withResolvers<IdentityReconcileResult>();
  state.evaluate.mockReturnValueOnce(old.promise);
  const mounted = render(view());
  await act(async () => {
    state.agent = { subject: 'did:ad:agent:new' };
    mounted.rerender(view());
  });
  await act(async () => old.resolve(mismatch));
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.workspace).not.toHaveBeenCalled();
});

it('shows the app while the account does not answer, and still acts on a late answer', async () => {
  vi.useFakeTimers();

  try {
    let answer: (result: IdentityReconcileResult) => void = () => undefined;
    state.evaluate.mockReturnValue(
      new Promise<IdentityReconcileResult>(resolve => {
        answer = resolve;
      }),
    );
    state.workspace.mockResolvedValue('none');
    const mounted = render(<IdentityReconcileGate>app</IdentityReconcileGate>);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(mounted.container.textContent).toBe('');

    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(mounted.container.textContent).toBe('app');

    await act(async () => {
      answer({
        ok: false,
        issue: {
          managedAccountEmail: 'me@example.com',
          localAgentSubject: 'did:ad:agent:old',
          expectedAgentSubject: 'did:ad:agent:new',
          reason: 'recovery_agent',
        },
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.navigate).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the app hidden while a known mismatch is being resolved', async () => {
  vi.useFakeTimers();

  try {
    state.evaluate.mockResolvedValue({
      ok: false,
      issue: {
        managedAccountEmail: 'me@example.com',
        localAgentSubject: 'did:ad:agent:old',
        expectedAgentSubject: 'did:ad:agent:new',
        reason: 'recovery_agent',
      },
    });
    state.workspace.mockReturnValue(new Promise(() => undefined));
    const mounted = render(<IdentityReconcileGate>app</IdentityReconcileGate>);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(mounted.container.textContent).toBe('');
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a pending workspace check after entering the unlock flow', async () => {
  const workspace = Promise.withResolvers<'none'>();
  state.evaluate.mockResolvedValue(mismatch);
  state.workspace.mockReturnValueOnce(workspace.promise);
  const mounted = render(view());
  await act(async () => {});
  state.pathname = '/app/welcome';
  await act(async () => mounted.rerender(view()));
  await act(async () => workspace.resolve('none'));
  expect(state.navigate).not.toHaveBeenCalled();
});

it('does not repoint the new identity at a stale server after sign-in', async () => {
  const server = Promise.withResolvers<{ ok: false; expectedOrigin: string }>();
  state.server.mockReturnValueOnce(server.promise);
  const mounted = render(view());
  await act(async () => {});
  state.agent = { subject: 'did:ad:agent:new' };
  await act(async () => mounted.rerender(view()));
  await act(async () =>
    server.resolve({ ok: false, expectedOrigin: 'https://old.example' }),
  );
  expect(state.setServer).not.toHaveBeenCalled();
});

it('ignores a stale placement and skips directory lookup for a local drive on the same path', async () => {
  const request = Promise.withResolvers<{
    ok: false;
    expectedOrigin: string;
  }>();
  state.server.mockReturnValueOnce(request.promise);
  const mounted = render(view());
  await act(async () => {});
  state.drive = 'did:ad:agent:old';
  await act(async () => mounted.rerender(view()));
  await act(async () =>
    request.resolve({ ok: false, expectedOrigin: 'https://old.example' }),
  );
  expect(state.server).toHaveBeenCalledTimes(1);
  expect(store.setDriveServer).not.toHaveBeenCalled();
  expect(store.setServerUrl).not.toHaveBeenCalled();
});

it('remembers a verified host even when it is already connected', async () => {
  state.server.mockResolvedValueOnce({
    ok: true,
    expectedOrigin: 'https://node.example',
  });
  render(view());
  await act(async () => {});
  expect(store.setDriveServer).toHaveBeenCalledWith(
    state.drive,
    'https://node.example',
  );
  expect(store.setServerUrl).not.toHaveBeenCalled();
});

it('still routes a current disposable mismatch to unlock', async () => {
  state.evaluate.mockResolvedValue(mismatch);
  render(view());
  await act(async () => {});
  expect(state.navigate).toHaveBeenCalledWith(
    expect.objectContaining({ to: '/app/welcome' }),
  );
  // The account's own identity is about to replace this one: linking this one
  // would point the account at the identity it is leaving.
  expect(state.link).not.toHaveBeenCalled();
});

it('changes nothing about the account when its identity could not be read', async () => {
  state.evaluate.mockResolvedValue({
    ok: false,
    issue: {
      ...mismatch.issue,
      expectedAgentSubject: null,
      reason: 'unknown',
    },
  });
  const { getByText } = render(view());
  await act(async () => {});
  expect(getByText('Workspace')).toBeTruthy();
  expect(state.binding).not.toHaveBeenCalled();
  expect(state.link).not.toHaveBeenCalled();
  expect(state.backup).not.toHaveBeenCalled();
});

it.each([true, false])(
  'asks before replacing an identity the account has no backup of (guest: %s)',
  async guest => {
    state.guest = guest;
    state.evaluate.mockResolvedValue({
      ok: false,
      issue: { ...mismatch.issue, reason: 'linked_agent' },
    });
    const { getByTestId } = render(view());
    await act(async () => {});
    expect(getByTestId('identity-conflict-keep')).toBeTruthy();
    expect(state.binding).not.toHaveBeenCalled();
    expect(state.link).not.toHaveBeenCalled();
  },
);

it('replaces the identity of the account only when someone chooses that', async () => {
  state.evaluate.mockResolvedValueOnce({
    ok: false,
    issue: { ...mismatch.issue, reason: 'linked_agent' },
  });
  const { getByTestId, getByText } = render(view());
  await act(async () => {});
  await act(async () => {
    fireEvent.click(getByTestId('identity-conflict-replace'));
  });
  expect(state.link).toHaveBeenCalledWith(
    expect.objectContaining({ subject: 'did:ad:agent:old' }),
    true,
  );
  expect(getByText('Workspace')).toBeTruthy();
});

it('says so when the account could not be changed', async () => {
  state.evaluate.mockResolvedValue({
    ok: false,
    issue: { ...mismatch.issue, reason: 'linked_agent' },
  });
  state.link.mockResolvedValue('failed');
  const { getByTestId, getByRole } = render(view());
  await act(async () => {});
  await act(async () => {
    fireEvent.click(getByTestId('identity-conflict-replace'));
  });
  expect(getByRole('alert').textContent).toContain('could not be changed');
});

it('leaves no binding behind when the account refuses the link', async () => {
  state.evaluate.mockResolvedValue({
    ok: false,
    issue: { ...mismatch.issue, reason: 'stale_local_agent' },
  });
  state.link.mockResolvedValue('failed');
  render(view());
  await act(async () => {});
  expect(state.link).toHaveBeenCalled();
  expect(state.binding).not.toHaveBeenCalled();
  expect(state.backup).not.toHaveBeenCalled();
});

it('links the identity the account adopted', async () => {
  state.evaluate.mockResolvedValue({
    ok: false,
    issue: { ...mismatch.issue, reason: 'stale_local_agent' },
  });
  render(view());
  await act(async () => {});
  expect(state.binding).toHaveBeenCalledWith(
    'a@example.com',
    'did:ad:agent:old',
  );
  expect(state.link).toHaveBeenCalledWith(
    expect.objectContaining({ subject: 'did:ad:agent:old' }),
    false,
  );
});

it('backs the identity up once the account has adopted it', async () => {
  render(view());
  await act(async () => {});
  expect(state.backup).toHaveBeenCalledWith(
    expect.objectContaining({ subject: 'did:ad:agent:old' }),
    'did:ad:home',
  );
  expect(state.message).not.toHaveBeenCalled();
});

it('backs the personal drive up in Cloud Vault once the account has adopted the identity', async () => {
  render(view());
  await act(async () => {});
  expect(state.personalVault).toHaveBeenCalledWith(store, 'did:ad:home');
  expect(state.navigate).not.toHaveBeenCalled();
});

it('does not enroll the current shared drive as an unknown personal drive', async () => {
  state.home = undefined;
  state.drive = 'atomic:someone-elses-drive';
  render(view());
  await act(async () => {});
  expect(state.personalVault).not.toHaveBeenCalled();
  expect(state.backup).toHaveBeenCalledWith(
    expect.objectContaining({ subject: 'did:ad:agent:old' }),
    undefined,
  );
});

it('keeps going when the vault backup fails', async () => {
  state.personalVault.mockRejectedValue(new Error('vault down'));
  state.backup.mockResolvedValue('no-secret');
  render(view());
  await act(async () => {});
  expect(state.personalVault).toHaveBeenCalled();
  // The report after it still runs.
  expect(state.message).toHaveBeenCalled();
});

it.each(['failed', 'linked_elsewhere', 'email_not_confirmed', 'skipped'])(
  'stores no backup when linking ended as %s',
  async outcome => {
    state.link.mockResolvedValue(outcome);
    render(view());
    await act(async () => {});
    expect(state.backup).not.toHaveBeenCalled();
    expect(state.vault).not.toHaveBeenCalled();
  },
);

it("turns on Cloud Vault for the guest's drives once the account adopts it, once", async () => {
  // A subject of its own: the gate remembers per session whom it started.
  state.agent = { subject: 'did:ad:agent:registered-guest' };
  const order: string[] = [];
  state.backup.mockImplementation(async () => {
    order.push('identity');

    return 'saved';
  });
  state.vault.mockImplementation(async () => {
    order.push('drives');

    return [];
  });
  const mounted = render(view());
  await act(async () => {});
  expect(state.vault).toHaveBeenCalledWith(
    store,
    expect.objectContaining({ subject: 'did:ad:agent:registered-guest' }),
  );
  // The identity backup first: the vault only trusts an adopted identity.
  expect(order).toEqual(['identity', 'drives']);

  state.pathname = '/app/other';
  mounted.rerender(view());
  await act(async () => {});
  expect(state.vault).toHaveBeenCalledTimes(1);
});

it('reports a guest that has no secret to back up, without navigating', async () => {
  state.backup.mockResolvedValue('no-secret');
  render(view());
  await act(async () => {});
  expect(state.message).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ tags: { flow: 'account-backup' } }),
  );
  expect(state.navigate).not.toHaveBeenCalled();
});

it('does not report a no-secret identity that is not a guest', async () => {
  state.guest = false;
  state.backup.mockResolvedValue('no-secret');
  render(view());
  await act(async () => {});
  expect(state.message).not.toHaveBeenCalled();
});

it.each(['some', 'unknown'])(
  'hands a %s workspace to the account, then switches without asking',
  async workspace => {
    state.evaluate.mockResolvedValue(mismatch);
    state.workspace.mockResolvedValue(workspace);
    const { queryByTestId } = render(view());
    await act(async () => {});
    expect(state.handOver).toHaveBeenCalledWith(
      store,
      expect.objectContaining({
        from: 'did:ad:agent:old',
        to: 'did:ad:agent:account',
        personalDrive: 'did:ad:home',
        carryOver: expect.any(Function),
      }),
    );
    // Unhosted drives are copied out of the old identity's database.
    await state.handOver.mock.calls[0][1].carryOver(['did:ad:kept']);
    expect(state.stage).toHaveBeenCalledWith(store, {
      from: 'did:ad:agent:old',
      to: 'did:ad:agent:account',
      drives: ['did:ad:kept'],
    });
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/app/welcome',
        search: expect.objectContaining({ step: 'signin' }),
      }),
    );
    expect(queryByTestId('identity-conflict')).toBeNull();
  },
);

it('keeps, but shares nothing from, an identity that is not a demo guest', async () => {
  state.guest = false;
  state.evaluate.mockResolvedValue(mismatch);
  state.workspace.mockResolvedValue('some');
  const { queryByTestId } = render(view());
  await act(async () => {});
  expect(state.handOver).not.toHaveBeenCalled();
  expect(state.archive).toHaveBeenCalledWith('did:ad:agent:old');
  expect(state.navigate).toHaveBeenCalledWith(
    expect.objectContaining({ to: '/app/welcome' }),
  );
  expect(queryByTestId('identity-conflict')).toBeNull();
});

it('does not hand over a workspace-less agent', async () => {
  state.evaluate.mockResolvedValue(mismatch);
  render(view());
  await act(async () => {});
  expect(state.handOver).not.toHaveBeenCalled();
  expect(state.navigate).toHaveBeenCalled();
});

it('asks, and reports, only when the handover fails', async () => {
  state.evaluate.mockResolvedValue(mismatch);
  state.workspace.mockResolvedValue('some');
  state.handOver.mockRejectedValue(new Error('save failed'));
  const { findByTestId } = render(view());
  expect(await findByTestId('identity-conflict')).toBeTruthy();
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.capture).toHaveBeenCalledOnce();
});

it('imports carried-over drives and lists handed-over ones once the account identity is active', async () => {
  state.agent = { subject: 'did:ad:agent:account' };
  render(view());
  await act(async () => {});
  expect(state.applyPending).toHaveBeenCalledWith(
    store,
    'did:ad:agent:account',
    expect.any(Function),
  );
  // Imports what was carried over into the account identity's database.
  await state.applyPending.mock.calls[0][2]('did:ad:agent:account');
  expect(state.importCarried).toHaveBeenCalledWith(
    store,
    'did:ad:agent:account',
  );
});

it('brings the workspace into the account from the conflict, then switches', async () => {
  state.evaluate.mockResolvedValue(mismatch);
  state.workspace.mockResolvedValue('some');
  state.handOver.mockRejectedValueOnce(new Error('offline'));
  const { findByTestId, queryByRole } = render(view());
  const bring = await findByTestId('identity-conflict-bring');
  // The two earlier choices stay, as fallbacks.
  expect(await findByTestId('identity-conflict-switch')).toBeTruthy();
  expect(await findByTestId('identity-conflict-keep')).toBeTruthy();
  expect(state.navigate).not.toHaveBeenCalled();

  await act(async () => fireEvent.click(bring));
  expect(state.handOver).toHaveBeenCalledTimes(2);
  expect(state.handOver).toHaveBeenLastCalledWith(
    store,
    expect.objectContaining({
      from: 'did:ad:agent:old',
      to: 'did:ad:agent:account',
    }),
  );
  expect(queryByRole('alert')).toBeNull();
  expect(state.navigate).toHaveBeenCalledWith(
    expect.objectContaining({
      to: '/app/welcome',
      search: expect.objectContaining({ step: 'signin' }),
    }),
  );
});

it('says so, and keeps the fallbacks, when bringing the workspace fails again', async () => {
  state.evaluate.mockResolvedValue(mismatch);
  state.workspace.mockResolvedValue('some');
  state.handOver.mockRejectedValue(new Error('offline'));
  const { findByTestId, findByRole } = render(view());
  const bring = await findByTestId('identity-conflict-bring');
  await act(async () => fireEvent.click(bring));
  expect(await findByRole('alert')).toBeTruthy();
  expect(await findByTestId('identity-conflict-switch')).toBeTruthy();
  expect(state.navigate).not.toHaveBeenCalled();
});

it('offers no bring-along for an identity that has hosted drives', async () => {
  state.guest = false;
  state.evaluate.mockResolvedValue(mismatch);
  state.workspace.mockResolvedValue('some');
  state.archive.mockRejectedValue(new Error('no stored key'));
  const { findByTestId, queryByTestId } = render(view());
  expect(await findByTestId('identity-conflict')).toBeTruthy();
  expect(queryByTestId('identity-conflict-bring')).toBeNull();
  expect(queryByTestId('identity-conflict-switch')).toBeTruthy();
});

it.each([
  ['opens the account identity at once when this device keeps it', true, 0],
  ['asks to sign in when a kept account does not open', false, 1],
])('%s', async (_, opened, signIns) => {
  state.kept = [{ subject: 'atomic:agent:account' }];
  state.switchTo.mockResolvedValue(opened);
  state.evaluate.mockResolvedValue({
    ok: false,
    issue: { ...mismatch.issue, reason: 'linked_agent' },
  });
  const { findByTestId } = render(view());
  const open = await findByTestId('identity-conflict-switch');
  await act(async () => fireEvent.click(open));
  expect(state.switchTo).toHaveBeenCalledWith('did:ad:agent:account');
  expect(state.navigate).toHaveBeenCalledTimes(signIns);
});
