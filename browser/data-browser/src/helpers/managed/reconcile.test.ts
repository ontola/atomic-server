import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  accountHasIdentity,
  accountMayBackUp,
  evaluateIdentityReconciliation,
  needsIdentityChoice,
  evaluateServerReconciliation,
  connectHostedDrive,
  localAgentIsDisposable,
} from './reconcile';
import { AtomicError, ErrorType } from '@tomic/react';
import { setManagedDeviceToken } from './api';
import { writeManagedAccountBinding } from './binding';
import { noteManagedSessionChanged } from './session';
import type { ManagedEnrollmentSummary } from './enrollmentApi';

const inTauri = vi.hoisted(() => ({ value: false }));
vi.mock('../tauri', async importOriginal => ({
  ...(await importOriginal<typeof import('../tauri')>()),
  isRunningInTauri: () => inTauri.value,
}));

/**
 * `evaluateServerReconciliation` calls `getManagedAccount()` /
 * `getManagedEnrollments()` internally (both plain `fetch` wrappers against
 * the control plane) rather than taking them as params — mirrors
 * `evaluateIdentityReconciliation`. Mock `fetch` by URL suffix, same
 * approach as `cloudSync.test.ts`.
 */
function mockFetch(opts: {
  account?: { email: string } | null;
  enrollments?: ManagedEnrollmentSummary[] | 'broken';
  recovery?: { agent_subject: string } | 'broken' | 'signed-out' | null;
  /** The agent the account is linked to, or the whole answer. */
  link?: string | object;
  /** What `GET /drives/host` answers, per drive. */
  driveHosts?: Record<string, string>;
}) {
  vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api');
  setManagedDeviceToken(null);
  // Forget the account an earlier test signed in with.
  noteManagedSessionChanged();
  globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);

    if (url.includes('/drives/host?')) {
      const drive = new URL(url).searchParams.get('drive') ?? '';
      const origin = opts.driveHosts?.[drive];

      return Promise.resolve(
        origin
          ? Response.json({ http_origin: origin })
          : new Response(null, { status: 204 }),
      );
    }

    if (url.endsWith('/me')) {
      if (!opts.account) {
        return Promise.resolve(new Response(null, { status: 401 }));
      }

      return Promise.resolve(Response.json(opts.account));
    }

    if (url.endsWith('/sync-enrollments')) {
      if (opts.enrollments === 'broken')
        return Promise.resolve(new Response(null, { status: 503 }));

      return Promise.resolve(Response.json(opts.enrollments ?? []));
    }

    if (url.endsWith('/agent-link')) {
      if (opts.recovery === 'signed-out')
        return Promise.resolve(new Response(null, { status: 401 }));

      return Promise.resolve(
        Response.json(
          typeof opts.link === 'string'
            ? { agent_subject: opts.link }
            : (opts.link ?? null),
        ),
      );
    }

    if (url.endsWith('/recovery-secret')) {
      if (opts.recovery === 'broken') {
        return Promise.resolve(new Response(null, { status: 500 }));
      }

      if (opts.recovery === 'signed-out') {
        return Promise.resolve(new Response(null, { status: 401 }));
      }

      if (!opts.recovery) {
        return Promise.resolve(new Response(null, { status: 404 }));
      }

      return Promise.resolve(
        Response.json({
          owner_email: opts.account?.email,
          wrappers: [],
          ...opts.recovery,
        }),
      );
    }

    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
}

function enrollment(
  overrides: Partial<ManagedEnrollmentSummary>,
): ManagedEnrollmentSummary {
  return {
    drive_subject: 'did:ad:drive1',
    agent_subject: 'did:ad:agent:abc',
    status: 'Active',
    http_origin: 'https://node1.atomicserver.eu',
    ...overrides,
  };
}

describe('evaluateServerReconciliation', () => {
  beforeEach(() =>
    vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api'),
  );
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(['did:ad:drive1', 'atomic:drive1'])(
    'remembers the verified server for %s before reading it',
    async requestedDrive => {
      mockFetch({
        account: { email: 'a@example.com' },
        enrollments: [enrollment({})],
      });
      const events: string[] = [];
      const store = {
        waitForServerConnected: vi.fn().mockResolvedValue(true),
        setServerUrl: (url: string) => events.push(url),
        isUnhostedDrive: () => false,
        setDriveServer: (drive: string) => events.push(drive),
      };
      const persist = vi.fn();
      expect(await connectHostedDrive(store, requestedDrive, persist)).toBe(
        true,
      );
      expect(events).toEqual([requestedDrive, 'https://node1.atomicserver.eu']);
      expect(persist).toHaveBeenCalledWith('https://node1.atomicserver.eu');
    },
  );

  it.each([true, false])(
    'keeps a local choice made before or during account discovery (already local %s)',
    async alreadyLocal => {
      mockFetch({
        account: { email: 'a@example.com' },
        enrollments: [enrollment({})],
      });
      const store = {
        waitForServerConnected: vi.fn(),
        setServerUrl: vi.fn(),
        isUnhostedDrive: vi.fn(() => true).mockReturnValueOnce(alreadyLocal),
        setDriveServer: vi.fn(),
      };
      const persist = vi.fn();
      expect(await connectHostedDrive(store, 'atomic:drive1', persist)).toBe(
        false,
      );
      expect(store.setDriveServer).not.toHaveBeenCalled();
      expect(store.setServerUrl).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
    },
  );

  it.each(['Pending', 'Disabled', 'Suspended'])(
    'does not connect a %s placement',
    async status => {
      mockFetch({
        account: { email: 'a@example.com' },
        enrollments: [enrollment({ status })],
      });
      const store = {
        waitForServerConnected: vi.fn().mockResolvedValue(true),
        setServerUrl: vi.fn(),
        isUnhostedDrive: vi.fn(() => false),
        setDriveServer: vi.fn(),
      };
      expect(await connectHostedDrive(store, 'did:ad:drive1', vi.fn())).toBe(
        false,
      );
      expect(store.setServerUrl).not.toHaveBeenCalled();
    },
  );

  /**
   * The desktop app reads every drive through its own node, which syncs with
   * the cloud node itself. 0.41.4 repointed it to the cloud node hosting the
   * current drive (and stored that as chosen), after which another drive that
   * only the device's node holds read as "not found".
   */
  describe('on the desktop app', () => {
    beforeEach(() => {
      inTauri.value = true;
    });
    afterEach(() => {
      inTauri.value = false;
    });

    it('keeps the embedded node for a drive hosted on a cloud node', async () => {
      mockFetch({
        account: { email: 'a@example.com' },
        enrollments: [enrollment({})],
      });

      expect(
        await evaluateServerReconciliation(
          'http://localhost:9883',
          'atomic:drive1',
        ),
      ).toEqual({ ok: true });
    });

    it('does not connect sign-in to the cloud node', async () => {
      mockFetch({
        account: { email: 'a@example.com' },
        enrollments: [enrollment({})],
      });
      const store = {
        waitForServerConnected: vi.fn().mockResolvedValue(true),
        setServerUrl: vi.fn(),
        isUnhostedDrive: vi.fn(() => false),
        setDriveServer: vi.fn(),
      };
      const persist = vi.fn();

      expect(await connectHostedDrive(store, 'atomic:drive1', persist)).toBe(
        false,
      );
      expect(store.setServerUrl).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
    });
  });

  it('does not switch to another subscribed drive', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({})],
    });
    const store = {
      waitForServerConnected: vi.fn(),
      setServerUrl: vi.fn(),
      isUnhostedDrive: vi.fn(() => false),
      setDriveServer: vi.fn(),
    };
    expect(await connectHostedDrive(store, 'did:ad:other', vi.fn())).toBe(
      false,
    );
    expect(store.setServerUrl).not.toHaveBeenCalled();
  });

  it('does not switch servers when discovery completes after its deadline', async () => {
    setManagedDeviceToken(null);
    let resolve!: (response: Response) => void;
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>(done => {
          resolve = done;
        }),
    );
    const store = {
      waitForServerConnected: vi.fn(),
      setServerUrl: vi.fn(),
      isUnhostedDrive: vi.fn(() => false),
      setDriveServer: vi.fn(),
    };
    expect(await connectHostedDrive(store, 'did:ad:drive1', vi.fn(), 1)).toBe(
      false,
    );
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({})],
    });
    resolve(new Response(JSON.stringify({ email: 'a@example.com' })));
    await new Promise(done => setTimeout(done, 0));
    expect(store.setServerUrl).not.toHaveBeenCalled();
  });

  it('is ok with no managed session (self-hosted / unhosted)', async () => {
    mockFetch({ account: null });

    const result = await evaluateServerReconciliation(
      'https://app.atomicserver.eu',
      'did:ad:drive1',
    );

    expect(result).toEqual({ ok: true });
  });

  it('returns to the known private server after visiting a cloud drive', async () => {
    mockFetch({ account: { email: 'a@example.com' }, enrollments: [] });
    expect(
      await evaluateServerReconciliation(
        'https://cloud.example',
        'atomic:private',
        'https://self.example',
      ),
    ).toEqual({ ok: false, expectedOrigin: 'https://self.example' });
  });

  it('is ok when there are no enrollments to match against', async () => {
    mockFetch({ account: { email: 'a@example.com' }, enrollments: [] });

    const result = await evaluateServerReconciliation(
      'https://app.atomicserver.eu',
      'did:ad:drive1',
    );

    expect(result).toEqual({ ok: true });
  });

  it('is ok when the current serverUrl already matches the enrollment origin', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({})],
    });

    const result = await evaluateServerReconciliation(
      'https://node1.atomicserver.eu',
      'did:ad:drive1',
    );

    expect(result).toEqual({
      ok: true,
      expectedOrigin: 'https://node1.atomicserver.eu',
    });
  });

  it('flags a mismatch and reports the expected origin', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({})],
    });

    const result = await evaluateServerReconciliation(
      'https://app.atomicserver.eu',
      'did:ad:drive1',
    );

    expect(result).toEqual({
      ok: false,
      expectedOrigin: 'https://node1.atomicserver.eu',
    });
  });

  it('ignores a disabled enrollment for the same drive', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({ status: 'Disabled' })],
    });

    const result = await evaluateServerReconciliation(
      'https://app.atomicserver.eu',
      'did:ad:drive1',
    );

    expect(result).toEqual({ ok: true });
  });

  it('resolves via the sole candidate when no drive is in view yet', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({})],
    });

    const result = await evaluateServerReconciliation(
      'https://app.atomicserver.eu',
      undefined,
    );

    expect(result).toEqual({
      ok: false,
      expectedOrigin: 'https://node1.atomicserver.eu',
    });
  });

  it('does not guess when no drive is in view and there are multiple candidates', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [
        enrollment({ drive_subject: 'did:ad:drive1' }),
        enrollment({
          drive_subject: 'did:ad:drive2',
          http_origin: 'https://node2.atomicserver.eu',
        }),
      ],
    });

    const result = await evaluateServerReconciliation(
      'https://app.atomicserver.eu',
      undefined,
    );

    expect(result).toEqual({ ok: true });
  });

  it('keeps the source server when placement exists but no data has arrived', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({ status: 'Pending', resource_count: 0 })],
    });
    expect(
      await evaluateServerReconciliation(
        'https://source.example',
        'did:ad:drive1',
      ),
    ).toEqual({ ok: true });
  });

  it('is ok when the matching enrollment has no http_origin yet', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({ http_origin: null })],
    });

    const result = await evaluateServerReconciliation(
      'https://app.atomicserver.eu',
      'did:ad:drive1',
    );

    expect(result).toEqual({ ok: true });
  });

  it('is ok (does not throw) when http_origin is malformed', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({ http_origin: 'not-a-url' })],
    });

    const result = await evaluateServerReconciliation(
      'https://app.atomicserver.eu',
      'did:ad:drive1',
    );

    expect(result).toEqual({ ok: true });
  });

  it('compares by origin, ignoring a trailing slash or path', async () => {
    mockFetch({
      account: { email: 'a@example.com' },
      enrollments: [enrollment({})],
    });

    const result = await evaluateServerReconciliation(
      'https://node1.atomicserver.eu/app/show?subject=x',
      'did:ad:drive1',
    );

    expect(result).toEqual({
      ok: true,
      expectedOrigin: 'https://node1.atomicserver.eu',
    });
  });
});

describe('evaluateIdentityReconciliation', () => {
  beforeEach(() =>
    vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api'),
  );
  afterEach(() => vi.unstubAllEnvs());
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  // A backup saved before the `did:ad:` → `atomic:` rename, read by an agent
  // loaded under the new spelling (or the other way round), is the same
  // agent. Calling it a mismatch sent the gate into the account switch and
  // the secret sign-in into ending the portal session.
  it('treats the legacy did:ad: spelling of the backup agent as the same agent', async () => {
    mockFetch({
      account: { email: 'legacy-backup@example.com' },
      recovery: { agent_subject: 'did:ad:agent:abc' },
      enrollments: [enrollment({ agent_subject: 'did:ad:agent:abc' })],
    });

    await expect(
      evaluateIdentityReconciliation('atomic:agent:abc'),
    ).resolves.toMatchObject({ ok: true });
  });

  it('treats the new atomic: spelling of the backup agent as the same agent', async () => {
    mockFetch({
      account: { email: 'new-backup@example.com' },
      recovery: { agent_subject: 'atomic:agent:abc' },
      enrollments: [enrollment({ agent_subject: 'atomic:agent:abc' })],
    });

    await expect(
      evaluateIdentityReconciliation('did:ad:agent:abc'),
    ).resolves.toMatchObject({ ok: true });
  });

  it('never reads a failed lookup as an account without an identity', async () => {
    mockFetch({
      account: { email: 'failed-lookup@example.com' },
      recovery: 'broken',
    });

    await expect(
      evaluateIdentityReconciliation('atomic:agent:guest'),
    ).resolves.toMatchObject({ ok: false, issue: { reason: 'unknown' } });
  });

  it.each([
    ['link', { link: {} }],
    ['backup', { recovery: {} as { agent_subject: string } }],
  ])(
    'never reads a %s that names nobody as an account without an identity',
    async (name, answer) => {
      mockFetch({
        account: { email: `nameless-${name}@example.com` },
        ...answer,
      });

      await expect(
        evaluateIdentityReconciliation('atomic:agent:guest'),
      ).resolves.toMatchObject({ ok: false, issue: { reason: 'unknown' } });
    },
  );

  it('reports the linked identity of an account without a backup', async () => {
    mockFetch({
      account: { email: 'linked@example.com' },
      link: 'atomic:agent:abc',
    });

    await expect(
      evaluateIdentityReconciliation('atomic:agent:guest'),
    ).resolves.toMatchObject({
      ok: false,
      issue: {
        reason: 'linked_agent',
        expectedAgentSubject: 'atomic:agent:abc',
      },
    });
  });

  it('does not read a session that just ended as an account without an identity', async () => {
    mockFetch({
      account: { email: 'ended@example.com' },
      recovery: 'signed-out',
    });

    await expect(
      evaluateIdentityReconciliation('atomic:agent:guest'),
    ).resolves.toMatchObject({ ok: false, issue: { reason: 'unknown' } });
  });

  // What the old Get started bug left behind: the new identity took the link
  // and the backup, while the hosted drives are enrolled to the first one.
  it.each([
    ['link', { link: 'atomic:agent:abc' }],
    ['backup', { recovery: { agent_subject: 'atomic:agent:abc' } }],
  ])(
    'accepts the identity of the account %s, also with an older enrollment',
    async (_, identity) => {
      mockFetch({
        account: { email: 'older-enrollment@example.com' },
        enrollments: [enrollment({ agent_subject: 'atomic:agent:first' })],
        ...identity,
      });

      await expect(
        evaluateIdentityReconciliation('atomic:agent:abc'),
      ).resolves.toMatchObject({ ok: true });
    },
  );

  it('does not let a binding outweigh the identity the account is linked to', async () => {
    mockFetch({
      account: { email: 'bound@example.com' },
      link: 'atomic:agent:abc',
    });
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
      removeItem: (key: string) => kept.delete(key),
    });
    writeManagedAccountBinding('bound@example.com', 'atomic:agent:guest');

    await expect(
      evaluateIdentityReconciliation('atomic:agent:guest'),
    ).resolves.toMatchObject({
      ok: false,
      issue: { reason: 'linked_agent' },
    });
  });

  it('knows an account that only shows its identity in an enrollment', async () => {
    mockFetch({
      account: { email: 'enrolled@example.com' },
      enrollments: [enrollment({ agent_subject: 'atomic:agent:first' })],
    });
    await expect(accountHasIdentity()).resolves.toBe(true);

    const result = await evaluateIdentityReconciliation('atomic:agent:other');
    expect(needsIdentityChoice(result, () => true)).toBe(true);
    expect(needsIdentityChoice(result, () => false)).toBe(false);

    mockFetch({ account: { email: 'new-here@example.com' } });
    await expect(accountHasIdentity()).resolves.toBe(false);
  });

  it('does not read enrollments it could not load as none', async () => {
    mockFetch({
      account: { email: 'busy@example.com' },
      enrollments: 'broken',
    });
    await expect(
      evaluateIdentityReconciliation('atomic:agent:guest'),
    ).resolves.toMatchObject({ ok: false, issue: { reason: 'unknown' } });
  });

  it('adopts for an account that has no identity', async () => {
    mockFetch({ account: { email: 'new@example.com' } });

    await expect(
      evaluateIdentityReconciliation('atomic:agent:guest'),
    ).resolves.toMatchObject({
      ok: false,
      issue: { reason: 'stale_local_agent' },
    });
  });

  it('still reports a genuinely different agent', async () => {
    mockFetch({
      account: { email: 'other-agent@example.com' },
      recovery: { agent_subject: 'did:ad:agent:abc' },
    });

    await expect(
      evaluateIdentityReconciliation('atomic:agent:xyz'),
    ).resolves.toMatchObject({
      ok: false,
      issue: { reason: 'recovery_agent' },
    });
  });
});

describe('accountMayBackUp', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.unstubAllEnvs();
  });

  it.each([
    ['names no identity, as after a refused link', {}, true],
    ['names this one', { link: 'atomic:agent:abc' }, true],
    ['names another one', { link: 'atomic:agent:other' }, false],
    ['could not say', { recovery: 'broken' as const }, false],
  ])('when the account %s', async (name, answer, allowed) => {
    mockFetch({ account: { email: `${name}@example.com` }, ...answer });

    await expect(accountMayBackUp('atomic:agent:abc')).resolves.toBe(allowed);
  });
});

describe('localAgentIsDisposable', () => {
  const personalDrive = 'https://atomicdata.dev/properties/personalDrive';

  function reader(resource: {
    error?: unknown;
    props?: Record<string, unknown>;
  }) {
    return {
      getResource: () =>
        Promise.resolve({
          error: resource.error,
          get: (property: string) => resource.props?.[property],
        }),
    };
  }

  it('keeps an agent that has a workspace', async () => {
    const store = reader({ props: { [personalDrive]: 'did:ad:drive1' } });

    expect(await localAgentIsDisposable(store, 'did:ad:agent:a')).toBe(false);
  });

  it('treats a guest (no personal drive) as disposable', async () => {
    expect(
      await localAgentIsDisposable(reader({ props: {} }), 'did:ad:agent:a'),
    ).toBe(true);
  });

  it('treats an agent the server does not know as disposable', async () => {
    expect(
      await localAgentIsDisposable(
        reader({ error: new AtomicError('gone', ErrorType.NotFound) }),
        'did:ad:agent:a',
      ),
    ).toBe(true);
  });

  it('keeps an agent when its resource reports a read error', async () => {
    expect(
      await localAgentIsDisposable(
        reader({ error: new Error('nope') }),
        'did:ad:agent:a',
      ),
    ).toBe(false);
  });

  it('keeps an agent when the local node cannot be read', async () => {
    const store = { getResource: () => Promise.reject(new Error('down')) };

    expect(await localAgentIsDisposable(store, 'did:ad:agent:a')).toBe(false);
  });
});

describe('connectHostedDrive for a drive this account did not enroll', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function store() {
    return {
      setServerUrl: vi.fn(),
      isUnhostedDrive: vi.fn(() => false),
      setDriveServer: vi.fn(),
      waitForServerConnected: vi.fn(async () => true),
    };
  }

  it('finds the node from the drive itself, signed in to another account', async () => {
    mockFetch({
      account: { email: 'member@example.com' },
      enrollments: [],
      driveHosts: { 'did:ad:shared': 'https://node1.atomic.place' },
    });
    const s = store();
    const persist = vi.fn();

    expect(await connectHostedDrive(s, 'did:ad:shared', persist)).toBe(true);
    expect(s.setDriveServer).toHaveBeenCalledWith(
      'did:ad:shared',
      'https://node1.atomic.place',
    );
    expect(s.setServerUrl).toHaveBeenCalledWith('https://node1.atomic.place');
    expect(persist).toHaveBeenCalledWith('https://node1.atomic.place');
  });

  it('finds the node without an account session', async () => {
    mockFetch({
      account: null,
      driveHosts: { 'did:ad:shared': 'https://node1.atomic.place' },
    });

    expect(await connectHostedDrive(store(), 'did:ad:shared', vi.fn())).toBe(
      true,
    );
  });

  it('leaves a drive nobody hosts alone', async () => {
    mockFetch({ account: null });
    const s = store();

    expect(await connectHostedDrive(s, 'did:ad:mine', vi.fn())).toBe(false);
    expect(s.setServerUrl).not.toHaveBeenCalled();
  });

  it('never follows a non-http origin', async () => {
    mockFetch({
      account: null,
      driveHosts: { 'did:ad:shared': 'javascript:alert(1)' },
    });

    expect(await connectHostedDrive(store(), 'did:ad:shared', vi.fn())).toBe(
      false,
    );
  });
});

describe('evaluateServerReconciliation without an account session', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('asks nobody about the drive when the app opens', async () => {
    mockFetch({
      account: null,
      driveHosts: { 'did:ad:shared': 'https://node1.atomic.place' },
    });

    expect(
      await evaluateServerReconciliation(
        'https://other.example',
        'did:ad:shared',
      ),
    ).toEqual({ ok: true });
    expect(
      vi
        .mocked(globalThis.fetch)
        .mock.calls.some(([input]) => String(input).includes('/drives/host')),
    ).toBe(false);
  });

  it('with a session, repoints a member to the drive host', async () => {
    mockFetch({
      account: { email: 'member@example.com' },
      enrollments: [],
      driveHosts: { 'did:ad:shared': 'https://node1.atomic.place' },
    });

    expect(
      await evaluateServerReconciliation(
        'https://other.example',
        'did:ad:shared',
      ),
    ).toEqual({ ok: false, expectedOrigin: 'https://node1.atomic.place' });
  });
});
