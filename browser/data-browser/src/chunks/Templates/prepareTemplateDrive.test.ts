import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import { prepareTemplateDrive } from './prepareTemplateDrive';
import { fetchManagedInfo } from '../../helpers/managedServer';
import { getManagedEnrollments } from '../../helpers/managed/enrollmentApi';
import { getManagedAccount } from '../../helpers/managed/session';
import { rememberOriginWithoutNode } from '../../helpers/originNode';
import { readManagedAccountBinding } from '../../helpers/managed/binding';

vi.mock('../../helpers/managedServer', () => ({
  fetchManagedInfo: vi.fn(),
}));
vi.mock('../../helpers/managed/enrollmentApi', () => ({
  getManagedEnrollments: vi.fn(),
}));
vi.mock('../../helpers/managed/session', () => ({
  getManagedAccount: vi.fn(),
}));

vi.mock('../../helpers/managed/binding', () => ({
  readManagedAccountBinding: vi.fn(),
}));

const home = 'did:ad:home';
const node = 'https://node1.example';

function fixture(local = false, guest = false) {
  const store = {
    getServerUrl: () => node,
    getAgent: () => ({
      subject: 'did:ad:agent:owner',
      privateDriveSubject: async () => home,
    }),
    // Real accounts get a personal drive at signup; demo guests never do.
    getResource: async () => ({ get: () => (guest ? undefined : home) }),
    isUnhostedDrive: () => local,
    makeDriveLocal: vi.fn(async () => {}),
    registerUnhostedDrive: vi.fn(),
  };

  return store as unknown as Store & typeof store;
}

beforeEach(() => {
  vi.mocked(fetchManagedInfo).mockReset();
  vi.mocked(fetchManagedInfo).mockResolvedValue({
    managed: true,
    portalUrl: 'https://portal.example',
  });
  vi.mocked(getManagedEnrollments).mockReset();
  vi.mocked(getManagedEnrollments).mockResolvedValue([]);
  vi.mocked(getManagedAccount).mockReset();
  vi.mocked(getManagedAccount).mockResolvedValue({ email: 'a@example.com' });
  // This device was linked to an account, unless a test says otherwise.
  vi.mocked(readManagedAccountBinding).mockReset();
  vi.mocked(readManagedAccountBinding).mockReturnValue({
    owner_email: 'a@example.com',
    expected_agent_subject: 'did:ad:agent:owner',
  });
});

describe('template drive preparation', () => {
  it('stops creation when the node does not answer the hosting check', async () => {
    const store = fixture();
    const expired = AbortSignal.abort(
      new DOMException('Timed out', 'TimeoutError'),
    );
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(expired);

    try {
      await expect(prepareTemplateDrive(store)).rejects.toThrow(
        'Try creating the drive again',
      );
      expect(fetchManagedInfo).toHaveBeenCalledWith(node, expired);
      expect(getManagedEnrollments).not.toHaveBeenCalled();
      expect(store.makeDriveLocal).not.toHaveBeenCalled();
    } finally {
      deadline.mockRestore();
    }
  });

  it('verifies the unenrolled home before creating a browser-only drive', async () => {
    const store = fixture();
    await prepareTemplateDrive(store);
    expect(getManagedEnrollments).toHaveBeenCalledWith(true);
    expect(store.makeDriveLocal).toHaveBeenCalledExactlyOnceWith(home);
  });

  it('keeps hosting when the home is enrolled on this node', async () => {
    const store = fixture();
    vi.mocked(getManagedEnrollments).mockResolvedValue([
      {
        drive_subject: home,
        agent_subject: 'did:ad:agent:owner',
        status: 'Active',
        http_origin: node,
      },
    ]);
    await prepareTemplateDrive(store);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  it('does not mistake another node enrollment for local hosting', async () => {
    const store = fixture();
    vi.mocked(getManagedEnrollments).mockResolvedValue([
      {
        drive_subject: home,
        agent_subject: 'did:ad:agent:owner',
        status: 'Active',
        http_origin: 'https://node2.example',
      },
    ]);
    await expect(prepareTemplateDrive(store)).rejects.toThrow(
      'hosted on another device',
    );
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  it('does not alter self-hosted or already local drives', async () => {
    const store = fixture(true);
    await prepareTemplateDrive(store);
    expect(getManagedEnrollments).not.toHaveBeenCalled();
    vi.mocked(fetchManagedInfo).mockResolvedValue({
      managed: false,
      portalUrl: null,
    });
    await prepareTemplateDrive(fixture());
    expect(getManagedEnrollments).not.toHaveBeenCalled();
  });

  it('keeps the remote route when verification fails', async () => {
    const store = fixture();
    store.makeDriveLocal.mockRejectedValue(new Error('Missing attachment'));
    await expect(prepareTemplateDrive(store)).rejects.toThrow(
      'Missing attachment',
    );
  });

  it('lets a demo guest create a browser-only drive without an account', async () => {
    const store = fixture(false, true);
    vi.mocked(getManagedAccount).mockResolvedValue(null);
    await prepareTemplateDrive(store);
    expect(getManagedEnrollments).not.toHaveBeenCalled();
    // Nothing to verify on the server: a guest's home was never there.
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
    expect(store.registerUnhostedDrive).toHaveBeenCalledExactlyOnceWith(home);
  });

  it('lets a guest with a Get started home create a drive, never linked to an account', async () => {
    const store = fixture();
    vi.mocked(getManagedAccount).mockResolvedValue(null);
    vi.mocked(readManagedAccountBinding).mockReturnValue(null);
    await prepareTemplateDrive(store);
    expect(getManagedEnrollments).not.toHaveBeenCalled();
    expect(store.registerUnhostedDrive).toHaveBeenCalledExactlyOnceWith(home);
  });

  it('still asks a signed-out account to sign in', async () => {
    const store = fixture();
    vi.mocked(getManagedAccount).mockResolvedValue(null);
    vi.mocked(getManagedEnrollments).mockRejectedValue(
      new Error('Sign in to check Cloud Server hosting.'),
    );
    await expect(prepareTemplateDrive(store)).rejects.toThrow('Sign in');
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  it('lets an open node host a new drive, even in a build that names an account service', async () => {
    vi.mocked(fetchManagedInfo).mockResolvedValue({
      managed: false,
      portalUrl: null,
    });
    await expect(prepareTemplateDrive(fixture())).resolves.toBe(false);
  });

  it('keeps a new drive local on a managed node and on an origin without a node', async () => {
    await expect(prepareTemplateDrive(fixture())).resolves.toBe(true);

    vi.mocked(fetchManagedInfo).mockResolvedValue({
      managed: false,
      portalUrl: null,
    });
    rememberOriginWithoutNode(node);

    try {
      await expect(prepareTemplateDrive(fixture())).resolves.toBe(true);
    } finally {
      rememberOriginWithoutNode(undefined);
    }
  });
});
