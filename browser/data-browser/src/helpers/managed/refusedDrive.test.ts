import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversations, core } from '@tomic/react';
import { healRefusedDrive, registerRefusedDriveHealing } from './refusedDrive';
import { setManagedDeviceToken } from './api';
import { noteManagedSessionChanged } from './session';
import { readManagedAccountBinding } from './binding';

vi.mock('./binding', () => ({ readManagedAccountBinding: vi.fn() }));

const DRIVE = 'did:ad:W2Q3';
const ME = 'did:ad:agent:me';
const OTHER = 'did:ad:agent:other';

/** What `store.getResource` resolves for a drive, as far as the decision reads. */
function resource(
  classes: string[] = [],
  error?: Error,
  ready = true,
  read?: unknown,
) {
  return {
    error,
    isReady: () => ready,
    get: (property: string) =>
      property === core.properties.read ? read : undefined,
    hasClasses: (...wanted: string[]) =>
      wanted.every(klass => classes.includes(klass)),
  };
}

function setup(local = false, found: unknown = resource()) {
  return {
    getResource: vi.fn(async () => found as never),
    getAgent: () => ({ subject: ME }) as never,
    isUnhostedDrive: vi.fn(() => local),
    normalizeSubject: (subject: string) =>
      subject.replace(/^did:ad:/, 'atomic:'),
    makeDriveLocal: vi.fn(async () => {}),
  };
}

describe('a drive the node refuses as not enrolled', () => {
  // The session answer is cached; a signed-out answer from one test must not
  // stand in for the next test's control plane.
  beforeEach(() => {
    noteManagedSessionChanged();
    // Linked to an account, unless a test says it never was.
    vi.mocked(readManagedAccountBinding).mockReturnValue({
      owner_email: 'a@example.com',
      expected_agent_subject: ME,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('moves to this browser when the account hosts nothing for it', async () => {
    const store = setup();

    expect(await healRefusedDrive(store, DRIVE, async () => [])).toBe(true);
    expect(store.makeDriveLocal).toHaveBeenCalledExactlyOnceWith(DRIVE);
  });

  it('is reported at once in the desktop app, which cannot move it', async () => {
    const found = {
      ...setup(),
      requireOnlineWrites: true,
      setRefusedDriveHandler: vi.fn(),
      refusedDriveUnresolved: vi.fn(),
    };
    const lookup = vi.fn(async () => []);
    registerRefusedDriveHealing(found as never, lookup);

    const handler = found.setRefusedDriveHandler.mock.calls[0][0];
    expect(await handler(DRIVE)).toBe(false);
    expect(found.makeDriveLocal).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('ignores enrollments of other drives and disabled ones', async () => {
    const store = setup();

    expect(
      await healRefusedDrive(store, DRIVE, async () => [
        { drive_subject: 'did:ad:other', status: 'Active' },
        { drive_subject: DRIVE, status: 'Disabled' },
      ]),
    ).toBe(true);
    expect(store.makeDriveLocal).toHaveBeenCalledOnce();
  });

  it.each(['Active', 'Pending', 'Suspended', 'Error'])(
    'does not move a drive with a %s enrollment, wherever it is hosted',
    async status => {
      const store = setup();

      expect(
        await healRefusedDrive(store, DRIVE, async () => [
          // Spelled the other way: the refusal and the account may differ.
          { drive_subject: 'atomic:W2Q3', status },
        ]),
      ).toBe(false);
      expect(store.makeDriveLocal).not.toHaveBeenCalled();
    },
  );

  it('does not move a drive when the enrollment lookup fails', async () => {
    const store = setup();

    expect(
      await healRefusedDrive(store, DRIVE, async () => {
        throw new Error('Could not check Cloud Server hosting.');
      }),
    ).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  it('moves a guest drive when the device was never linked to an account', async () => {
    vi.mocked(readManagedAccountBinding).mockReturnValue(null);
    const store = setup();

    expect(
      await healRefusedDrive(store, DRIVE, async () => {
        throw new Error('Sign in to check Cloud Server hosting.');
      }),
    ).toBe(true);
    expect(store.makeDriveLocal).toHaveBeenCalledExactlyOnceWith(DRIVE);
  });

  it('does not move a drive when nobody is signed in', async () => {
    vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api');
    setManagedDeviceToken(null);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/me'))
        return new Response(null, { status: 401 });

      throw new Error(`Unexpected fetch: ${String(input)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const store = setup();

    expect(await healRefusedDrive(store, DRIVE)).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('asks the control plane when signed in, and moves a drive it does not list', async () => {
    vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api');
    setManagedDeviceToken(null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);

        if (url.endsWith('/me')) return Response.json({ email: 'a@b.c' });
        if (url.endsWith('/sync-enrollments'))
          return Response.json([
            { drive_subject: 'did:ad:other', status: 'Active' },
          ]);

        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );
    const store = setup();

    expect(await healRefusedDrive(store, DRIVE)).toBe(true);
    expect(store.makeDriveLocal).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('does not move a drive when the control plane cannot be reached', async () => {
    vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api');
    setManagedDeviceToken(null);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);

        if (url.endsWith('/me')) return Response.json({ email: 'a@b.c' });

        return new Response('oops', { status: 502 });
      }),
    );
    const store = setup();

    expect(await healRefusedDrive(store, DRIVE)).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('leaves the refusal to be reported when the local copy cannot be verified', async () => {
    const store = setup();
    store.makeDriveLocal.mockRejectedValue(new Error('Sign in first'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await healRefusedDrive(store, DRIVE, async () => [])).toBe(false);
  });

  it('never moves an encrypted conversation, whatever the account hosts', async () => {
    const store = setup(false, resource([conversations.classes.conversation]));
    const lookup = vi.fn(async () => []);

    expect(await healRefusedDrive(store, DRIVE, lookup)).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('moves a conversation with only yourself, a note to self', async () => {
    const store = setup(
      false,
      resource([conversations.classes.conversation], undefined, true, [ME]),
    );

    expect(await healRefusedDrive(store, DRIVE, async () => [])).toBe(true);
    expect(store.makeDriveLocal).toHaveBeenCalledExactlyOnceWith(DRIVE);
  });

  it('still asks what the account hosts before moving a note to self', async () => {
    const store = setup(
      false,
      resource([conversations.classes.conversation], undefined, true, [ME]),
    );

    expect(
      await healRefusedDrive(store, DRIVE, async () => [
        { drive_subject: DRIVE, status: 'Active' },
      ]),
    ).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  it.each([
    ['with someone else', [ME, OTHER]],
    ['of someone else only', [OTHER]],
    ['whose members are unreadable', undefined],
    ['with no members', []],
  ])('does not move a conversation %s', async (_, read) => {
    const store = setup(
      false,
      resource([conversations.classes.conversation], undefined, true, read),
    );
    const lookup = vi.fn(async () => []);

    expect(await healRefusedDrive(store, DRIVE, lookup)).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does not move a note to self when nobody is signed in', async () => {
    const store = {
      ...setup(
        false,
        resource([conversations.classes.conversation], undefined, true, [ME]),
      ),
      getAgent: () => undefined,
    };

    expect(await healRefusedDrive(store, DRIVE, async () => [])).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  it('does not move a conversation that cannot be read here, even one of yours', async () => {
    const store = setup(
      false,
      resource(
        [conversations.classes.conversation],
        new Error('Not found'),
        true,
        [ME],
      ),
    );

    expect(await healRefusedDrive(store, DRIVE, async () => [])).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  it('moves a plain drive that is readable here', async () => {
    const store = setup(
      false,
      resource(['https://atomicdata.dev/classes/Drive']),
    );

    expect(await healRefusedDrive(store, DRIVE, async () => [])).toBe(true);
    expect(store.getResource).toHaveBeenCalledWith(DRIVE);
    expect(store.makeDriveLocal).toHaveBeenCalledOnce();
  });

  it.each([
    ['carries an error', resource([], new Error('Not found'))],
    ['is not ready', resource([], undefined, false)],
  ])('does not move a drive whose resource %s', async (_, found) => {
    const store = setup(false, found);

    expect(await healRefusedDrive(store, DRIVE, async () => [])).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  it('does not move a drive whose resource cannot be read', async () => {
    const store = setup();
    store.getResource.mockRejectedValue(new Error('timed out'));

    expect(await healRefusedDrive(store, DRIVE, async () => [])).toBe(false);
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  it('has nothing to do for a drive that is already browser-only', async () => {
    const store = setup(true);
    const lookup = vi.fn(async () => []);

    expect(await healRefusedDrive(store, DRIVE, lookup)).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
    expect(store.makeDriveLocal).not.toHaveBeenCalled();
  });

  describe('when the first lookup cannot decide', () => {
    /** A store whose handler the test calls like a refusal would. */
    function registered(local = false, found: unknown = resource()) {
      const store = setup(local, found);
      const unresolved = vi.fn();
      let handler: ((drive: string) => Promise<boolean>) | undefined;
      const full = {
        ...store,
        refusedDriveUnresolved: unresolved,
        setRefusedDriveHandler: vi.fn(h => {
          handler = h;

          return () => {};
        }),
      };
      const stop = registerRefusedDriveHealing(full as never, lookup as never);

      return { store, stop, unresolved, refuse: () => handler!(DRIVE) };
    }

    let lookup: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.useFakeTimers();
      lookup = vi.fn();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('moves the drive once a rate limited lookup succeeds', async () => {
      lookup
        .mockRejectedValueOnce(
          new Error('Could not check Cloud Server hosting.'),
        )
        .mockResolvedValue([]);
      const { store, stop, refuse } = registered();

      expect(await refuse()).toBe('pending');
      expect(store.makeDriveLocal).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      expect(store.makeDriveLocal).toHaveBeenCalledExactlyOnceWith(DRIVE);
      stop();
    });

    it('moves a drive that was not readable yet once it is', async () => {
      lookup.mockResolvedValue([]);
      const { store, stop, refuse } = registered(
        false,
        resource([], undefined, false),
      );

      expect(await refuse()).toBe('pending');
      store.getResource.mockResolvedValue(resource() as never);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(store.makeDriveLocal).toHaveBeenCalledOnce();
      stop();
    });

    it('asks only once while a retry is pending', async () => {
      lookup.mockRejectedValue(new Error('429'));
      const { stop, refuse } = registered();

      await refuse();
      await refuse();
      expect(lookup).toHaveBeenCalledOnce();
      stop();
    });

    it('never retries a drive an enrollment hosts', async () => {
      lookup.mockResolvedValue([{ drive_subject: DRIVE, status: 'Pending' }]);
      const { store, stop, refuse } = registered();

      expect(await refuse()).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lookup).toHaveBeenCalledOnce();
      expect(store.makeDriveLocal).not.toHaveBeenCalled();
      stop();
    });

    it('lets the store tell the person once when a retry finds an enrollment', async () => {
      lookup
        .mockRejectedValueOnce(new Error('429'))
        .mockResolvedValue([{ drive_subject: DRIVE, status: 'Active' }]);
      const { store, stop, unresolved, refuse } = registered();

      expect(await refuse()).toBe('pending');
      expect(unresolved).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(unresolved).toHaveBeenCalledExactlyOnceWith(DRIVE);
      expect(store.makeDriveLocal).not.toHaveBeenCalled();
      stop();
    });

    it('leaves the first answer to the store when an enrollment hosts the drive', async () => {
      lookup.mockResolvedValue([{ drive_subject: DRIVE, status: 'Active' }]);
      const { unresolved, stop, refuse } = registered();

      expect(await refuse()).toBe(false);
      expect(unresolved).not.toHaveBeenCalled();
      stop();
    });

    it('tells the person only after the last retry fails', async () => {
      lookup.mockRejectedValue(new Error('429'));
      const { stop, unresolved, refuse } = registered();

      await refuse();

      for (const wait of [30_000, 60_000, 120_000, 300_000, 600_000]) {
        await vi.advanceTimersByTimeAsync(wait);
        expect(unresolved).not.toHaveBeenCalled();
      }

      await vi.advanceTimersByTimeAsync(900_000);
      expect(unresolved).toHaveBeenCalledExactlyOnceWith(DRIVE);
      stop();
    });

    it('stops retrying when unregistered', async () => {
      lookup.mockRejectedValue(new Error('429'));
      const { store, stop, refuse } = registered();

      await refuse();
      stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lookup).toHaveBeenCalledOnce();
      expect(store.makeDriveLocal).not.toHaveBeenCalled();
    });
  });
});
