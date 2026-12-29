import { describe, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import {
  bookmarkDrive,
  inviteHostDrive,
  knownInviteDrive,
  openShared,
} from './inviteHostDrive';

const restore = vi.hoisted(() => vi.fn());
vi.mock('../hooks/useAccountDriveCatalog', () => ({
  restoreOnAccountList: restore,
}));
vi.mock('@tomic/react', () => ({
  canonicalizeScheme: (s: string) => s.replace(/^did:ad:/, 'atomic:'),
  core: { properties: { parent: 'parent', sharedWithMe: 'sharedWithMe' } },
  SaveQueuedError: class extends Error {},
  server: { classes: { drive: 'Drive' }, properties: { drives: 'drives' } },
}));

vi.mock('./managed/desktopDrive', () => ({ desktopServers: () => undefined }));

const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';

type Fake = {
  subject: string;
  error?: Error;
  classes?: string[];
  props?: Record<string, unknown>;
};

function storeWith(...fakes: Fake[]) {
  const resources = new Map(
    fakes.map(fake => [
      fake.subject,
      {
        subject: fake.subject,
        error: fake.error,
        isReady: () => true,
        hasClasses: (c: string) => !!fake.classes?.includes(c),
        getClasses: () => fake.classes ?? [],
        get: (p: string) => fake.props?.[p],
      },
    ]),
  );

  return {
    resources,
    fetchResourceFromServer: vi.fn().mockResolvedValue(undefined),
    getResource: vi.fn(async (subject: string) => resources.get(subject)),
  } as unknown as Store;
}

describe('the drive an invite lands in', () => {
  it('is the drive stamped on the invited folder, even when the drive root is unreadable', async () => {
    const store = storeWith(
      {
        subject: 'did:ad:folder',
        props: { parent: 'did:ad:drive', [DRIVE_PROP]: 'did:ad:drive' },
      },
      { subject: 'did:ad:drive', error: new Error('Unauthorized') },
    );

    await expect(inviteHostDrive(store, 'did:ad:folder')).resolves.toBe(
      'did:ad:drive',
    );
  });

  it('is the drive itself for an invite to a drive', async () => {
    const store = storeWith({ subject: 'did:ad:drive', classes: ['Drive'] });

    await expect(inviteHostDrive(store, 'did:ad:drive')).resolves.toBe(
      'did:ad:drive',
    );
  });

  it('is unknown for an unstamped resource that is no drive', async () => {
    const store = storeWith({ subject: 'did:ad:loose' });

    await expect(inviteHostDrive(store, 'did:ad:loose')).resolves.toBe(
      undefined,
    );
  });

  it('is unknown when the invited resource cannot be read', async () => {
    const store = storeWith({
      subject: 'did:ad:folder',
      error: new Error('Unauthorized'),
      props: { [DRIVE_PROP]: 'did:ad:drive' },
    });

    await expect(inviteHostDrive(store, 'did:ad:folder')).resolves.toBe(
      undefined,
    );
  });
});

describe('saving the drive of an invite already accepted', () => {
  function storeWithHome(drives: string[]) {
    const home = {
      subject: 'did:ad:home',
      error: undefined,
      isReady: () => true,
      hasUnsavedChanges: () => false,
      getSubjects: (p: string) => (p === 'drives' ? drives : []),
      push: vi.fn((_p: string, values: string[]) => drives.push(...values)),
      save: vi.fn().mockResolvedValue(undefined),
    };
    const store = {
      privateDriveSubject: vi.fn().mockResolvedValue('did:ad:home'),
      getResource: vi.fn().mockResolvedValue(home),
    } as unknown as Store;

    return { store, home };
  }

  it('adds the drive to the saved drives once', async () => {
    const { store, home } = storeWithHome([]);

    await bookmarkDrive(store, 'did:ad:drive');
    await bookmarkDrive(store, 'atomic:drive');

    expect(home.push).toHaveBeenCalledTimes(1);
    expect(home.push).toHaveBeenCalledWith('drives', ['did:ad:drive'], true);
    expect(home.save).toHaveBeenCalledTimes(1);
    // Joined again, it is back on the list, also when it was removed.
    expect(restore).toHaveBeenLastCalledWith(expect.anything(), 'atomic:drive');
  });

  it('never lists the private drive itself', async () => {
    const { store, home } = storeWithHome([]);

    await bookmarkDrive(store, 'did:ad:home');

    expect(home.push).not.toHaveBeenCalled();
  });
});

describe('the drive of an invite the agent already has access to', () => {
  it('comes from the copy the store holds, without a second server read', async () => {
    const store = storeWith({
      subject: 'did:ad:folder',
      props: { [DRIVE_PROP]: 'did:ad:drive' },
    });

    await expect(knownInviteDrive(store, 'did:ad:folder')).resolves.toBe(
      'did:ad:drive',
    );
    expect(store.fetchResourceFromServer).not.toHaveBeenCalled();
  });

  it('is the drive itself for an invite to a drive', async () => {
    const store = storeWith({ subject: 'did:ad:drive', classes: ['Drive'] });

    await expect(knownInviteDrive(store, 'did:ad:drive')).resolves.toBe(
      'did:ad:drive',
    );
  });

  it('is unknown when reading the target fails', async () => {
    const store = storeWith();
    vi.mocked(store.getResource).mockRejectedValueOnce(new Error('offline'));

    await expect(knownInviteDrive(store, 'did:ad:folder')).resolves.toBe(
      undefined,
    );
  });
});

describe('opening the notification of a share', () => {
  const homeOf = (store: Store) => {
    const home = { subject: 'did:ad:home', push: vi.fn(), save: vi.fn() };
    const getResource = store.getResource;
    Object.assign(store, {
      privateDriveSubject: async () => home.subject,
      getResource: async (subject: string) =>
        subject === home.subject ? home : getResource(subject),
    });

    return home;
  };

  it('lists the page and its drive, as accepting an invite does', async () => {
    const store = storeWith({
      subject: 'did:ad:folder',
      props: { [DRIVE_PROP]: 'did:ad:drive' },
    });
    const home = homeOf(store);
    await openShared(store, 'did:ad:folder');
    expect(home.push.mock.calls).toEqual([
      ['sharedWithMe', ['did:ad:folder'], true],
      ['drives', ['did:ad:drive'], true],
    ]);
    expect(home.save).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenLastCalledWith(store, 'did:ad:drive');
  });

  it('lists nothing that cannot be read any more', async () => {
    const store = storeWith({
      subject: 'did:ad:folder',
      error: new Error('Unauthorized'),
      props: { [DRIVE_PROP]: 'did:ad:drive' },
    });
    const home = homeOf(store);
    await openShared(store, 'did:ad:folder');
    expect(home.push).not.toHaveBeenCalled();
    expect(home.save).not.toHaveBeenCalled();
  });
});
