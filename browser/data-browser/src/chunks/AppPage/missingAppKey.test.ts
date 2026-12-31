import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AtomicError,
  core,
  reissueAppKey,
  revokeAccessAgent,
  server,
  type LocalFirstApp,
  type Store,
} from '@tomic/react';
import { appAgentOf, finishNewApp } from './appAgent';
import {
  handOverAppKey,
  hasPendingAppKey,
  retryPendingAppKeys,
} from './appKeyHandover';
import { grantAppTable } from './appTableAccess';
import { handleRequest } from './hostStore';
import { giveMissingAppKey } from './missingAppKey';

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  signRequest: vi.fn(async () => ({})),
  reissueAppKey: vi.fn(),
  revokeAccessAgent: vi.fn(),
}));
vi.mock('./appKeyHandover', async importOriginal => ({
  ...(await importOriginal<typeof import('./appKeyHandover')>()),
  handOverAppKey: vi.fn(),
  hasPendingAppKey: vi.fn(async () => false),
  retryPendingAppKeys: vi.fn(async () => false),
}));

const APP = 'did:ad:app';
const DRIVE = 'did:ad:drive';
/** Not in the app. */
const TABLE = 'did:ad:table';
const REFUSED = 'This app has no key of its own; connect an identity';
const ELSEWHERE = `${APP} writes as its own agent new, but this node holds no key for it; connect the app's identity`;

type State = {
  state: 'missing' | 'active' | 'revoked';
  agent?: string;
  knownAgent?: string;
  refusal?: string;
};

/** What the server holds for the app. */
let held: State;
let writes: number;
/** What it says to a write as long as it holds no key. */
let refused: string;
/** What this device made and the server has not seen, and until when. */
let unsent: Set<string>;
let delivery: Promise<void>;
let log: string[];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
  held = { state: 'missing' };
  writes = 0;
  refused = REFUSED;
  unsent = new Set();
  delivery = Promise.resolve();
  log = [];
  vi.mocked(reissueAppKey).mockResolvedValue({
    agent: 'new',
    secret: 'secret',
    previous: ['old'],
  });
  vi.mocked(retryPendingAppKeys).mockResolvedValue(false);
  vi.mocked(handOverAppKey).mockImplementation(async () => {
    log.push('key');
    held = { state: 'active', agent: 'new' };

    return true;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('/app-agent'))
        return Response.json({ handover: 'initialize-only-v1', ...held });
      writes++;
      log.push('write');

      return held.state === 'active'
        ? Response.json({ subject: 'did:ad:row' })
        : new Response(refused, { status: 400 });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function fakeStore({ mayWrite = true, isA = 'did:ad:app-class' } = {}) {
  const me = { subject: 'did:ad:agent:me' };

  return {
    getAgent: () => me,
    getServerUrl: () => 'https://node.test',
    isUnhostedDrive: () => false,
    isUnhostedSubject: () => false,
    resources: new Map(),
    normalizeSubject: (subject: string) => subject,
    getSyncStatus: () => ({ serverConnected: false }),
    outbox: {
      whenHydrated: async () => undefined,
      getEntry: (subject: string) =>
        unsent.has(subject) ? { signedGenesis: {} } : undefined,
    },
    getResource: async (subject: string) => ({
      subject,
      get: (property: string) =>
        property === core.properties.parent &&
        subject !== APP &&
        subject !== TABLE
          ? APP
          : undefined,
      getPropVals: () => ({}),
      loadRights: async () => undefined,
      hasClasses: (...classes: string[]) => classes.includes(isA),
      canWrite: async () => [mayWrite, undefined],
      save: async () => {
        await delivery;
        log.push(`deliver ${subject}`);
        unsent.delete(subject);
      },
    }),
  } as unknown as Store;
}

const save = (store: Store) =>
  handleRequest(store, APP, DRIVE, {
    __atomic: true,
    id: 1,
    op: 'save',
    subject: 'did:ad:row',
    propVals: { 'did:ad:x': 1 },
  });

describe('an app the server holds no key for', () => {
  it('gets one at its first write, which then lands', async () => {
    const store = fakeStore();
    await expect(save(store)).resolves.toEqual({ subject: 'did:ad:row' });
    expect(writes).toBe(2);
    expect(handOverAppKey).toHaveBeenCalledWith(store, {
      app: APP,
      drive: DRIVE,
      secret: 'secret',
      agent: 'new',
    });
    // The identity whose key is gone loses its rights, and only that one.
    expect(vi.mocked(revokeAccessAgent).mock.calls).toEqual([
      [store, 'old', [APP]],
    ]);
  });

  // These go to the node by another way than an ordinary write.
  it.each([
    ['setMarkdown', { subject: 'did:ad:row', markdown: '# Hi' }],
    // On the drive's own server, so without a question about another one.
    ['importFile', { url: 'https://node.test/a.png' }],
  ])('gets one at its first %s too', async (op, extra) => {
    const store = fakeStore();
    await expect(
      handleRequest(store, APP, DRIVE, {
        __atomic: true,
        id: 1,
        op,
        ...extra,
      }),
    ).resolves.toEqual({ subject: 'did:ad:row' });
    expect(writes).toBe(2);
    expect(reissueAppKey).toHaveBeenCalledTimes(1);
  });

  it('gets one key for several writes at once', async () => {
    const store = fakeStore();
    await Promise.all([save(store), save(store), save(store)]);
    expect(reissueAppKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the key of the device that was first', async () => {
    vi.mocked(handOverAppKey).mockImplementation(async () => {
      held = { state: 'active', agent: 'other-device' };

      return false;
    });
    const store = fakeStore();
    await save(store);
    // Only the key this device made for nothing: the other device has taken
    // back the old one.
    expect(vi.mocked(revokeAccessAgent).mock.calls).toEqual([
      [store, 'new', [APP]],
    ]);
  });

  it('uses the key another device gave it meanwhile', async () => {
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const response = await answer(url, init);
      held = { state: 'active', agent: 'other-device' };

      return response;
    });
    await save(fakeStore());
    expect(reissueAppKey).not.toHaveBeenCalled();
  });

  it.each([
    ['someone who may only read', fakeStore({ mayWrite: false })],
    ['a packaged app', fakeStore({ isA: server.classes.installation })],
  ])('gets none from or for %s', async (_, store) => {
    await expect(save(store)).rejects.toThrow('no key of its own');
    expect(writes).toBe(1);
    expect(reissueAppKey).not.toHaveBeenCalled();
  });

  it('gets none when somebody revoked it', async () => {
    held = { state: 'revoked' };
    await expect(save(fakeStore())).rejects.toThrow('no key of its own');
    expect(reissueAppKey).not.toHaveBeenCalled();
  });

  it('keeps the old rights and the refusal when the key does not arrive', async () => {
    vi.mocked(handOverAppKey).mockRejectedValue(new Error('offline'));
    await expect(save(fakeStore())).rejects.toThrow('no key of its own');
    expect(writes).toBe(1);
    expect(revokeAccessAgent).not.toHaveBeenCalled();
  });

  it('is no reason to try again for another refusal', async () => {
    vi.mocked(fetch).mockImplementation(
      async () => new Response('Not allowed', { status: 400 }),
    );
    await expect(save(fakeStore())).rejects.toThrow('Not allowed');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('an app whose identity the server knows, but not its key', () => {
  beforeEach(() => {
    refused = ELSEWHERE;
  });

  const untouched = () => {
    expect(reissueAppKey).not.toHaveBeenCalled();
    expect(handOverAppKey).not.toHaveBeenCalled();
    expect(revokeAccessAgent).not.toHaveBeenCalled();
  };

  it('gets the key this device still has, and the write lands', async () => {
    vi.mocked(hasPendingAppKey).mockResolvedValueOnce(true);
    let tries = 0;
    // Not in sync yet, just after a load: the first tries send nothing.
    vi.mocked(retryPendingAppKeys).mockImplementation(async () => {
      if (++tries === 3) held = { state: 'active', agent: 'new' };

      return false;
    });
    const store = fakeStore();
    await expect(save(store)).resolves.toEqual({ subject: 'did:ad:row' });
    expect(writes).toBe(2);
    expect(retryPendingAppKeys).toHaveBeenLastCalledWith(store, {
      app: APP,
      drive: DRIVE,
    });
    untouched();
  });

  it('is named once the key this device kept is there', async () => {
    vi.mocked(hasPendingAppKey)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);
    vi.mocked(retryPendingAppKeys).mockImplementationOnce(async () => {
      held = { state: 'active', agent: 'new' };

      return false;
    });
    await expect(
      appAgentOf(fakeStore(), { app: APP, drive: DRIVE }),
    ).resolves.toBe('new');
    untouched();
  });

  // Another node may hold the key, and the app writes there with it.
  it('keeps its identity when this device has no key for it', async () => {
    await expect(save(fakeStore())).rejects.toThrow('holds no key');
    expect(writes).toBe(1);
    expect(retryPendingAppKeys).not.toHaveBeenCalled();
    untouched();
  });
});

describe('an app whose agent the server names while it lacks the key', () => {
  const ref = { app: APP, drive: DRIVE };

  const nothingIssued = () => {
    expect(reissueAppKey).not.toHaveBeenCalled();
    expect(handOverAppKey).not.toHaveBeenCalled();
    expect(revokeAccessAgent).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    held = { state: 'missing', knownAgent: 'other', refusal: ELSEWHERE };
  });

  it('gets no new key', async () => {
    await expect(giveMissingAppKey(fakeStore(), ref)).resolves.toBe(false);
    nothingIssued();
  });

  it('gets no new key when the agent arrives during the check', async () => {
    held = { state: 'missing' };
    vi.mocked(retryPendingAppKeys).mockImplementationOnce(async () => {
      held = { state: 'missing', knownAgent: 'other' };

      return false;
    });
    await expect(giveMissingAppKey(fakeStore(), ref)).resolves.toBe(false);
    nothingIssued();
  });

  it('gets the key this device kept', async () => {
    vi.mocked(hasPendingAppKey).mockResolvedValueOnce(true);
    let tries = 0;
    vi.mocked(retryPendingAppKeys).mockImplementation(async () => {
      if (++tries === 3) held = { state: 'active', agent: 'other' };

      return false;
    });
    await expect(giveMissingAppKey(fakeStore(), ref)).resolves.toBe(true);
    nothingIssued();
  });

  it('says why when a person lets it change a table', async () => {
    await expect(
      grantAppTable(fakeStore(), { ...ref, table: TABLE }),
    ).rejects.toThrow('holds no key');
    nothingIssued();
  });
});

describe('an app that is opened before the server has it', () => {
  const ROW = 'did:ad:row';

  /** What `createLocalFirstApp` returns; `deliver` ends with `release`. */
  function made() {
    let release!: () => void;
    let refuse!: (error: Error) => void;
    delivery = new Promise((resolve, reject) => {
      release = resolve;
      refuse = reject;
    });
    const deliver = vi.fn(async () => {
      await delivery;
      log.push('app');

      return { agent: 'new', secret: 'secret' };
    });

    return {
      release,
      refuse,
      deliver,
      app: { app: APP, deliver } as unknown as LocalFirstApp,
    };
  }

  const told = (store: Store) => {
    const notifyError = vi.fn();
    Object.assign(store, { notifyError });

    return notifyError;
  };

  it('holds its writes until the one key it gets is there', async () => {
    const store = fakeStore();
    const { app, deliver, release } = made();
    // Resolves with the server still silent.
    await finishNewApp(store, DRIVE, app);
    const saves = [save(store), save(store)];
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(log).toEqual([]);
    release();
    await expect(Promise.all(saves)).resolves.toHaveLength(2);
    expect(log).toEqual(['app', 'key', 'write', 'write']);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(reissueAppKey).not.toHaveBeenCalled();
    expect(revokeAccessAgent).not.toHaveBeenCalled();
  });

  it('keeps its key from before the app names it', async () => {
    const { app, deliver, release } = made();
    const finishing = finishNewApp(fakeStore(), DRIVE, app);
    release();
    await finishing;
    expect(deliver).toHaveBeenCalledWith(expect.any(Function));
  });

  it('delivers itself first when a reload cut that off, then gets a key', async () => {
    unsent = new Set([APP, ROW]);
    await expect(save(fakeStore())).resolves.toEqual({ subject: ROW });
    // The first write is what tells that the key is gone.
    expect(log).toEqual([
      `deliver ${APP}`,
      `deliver ${ROW}`,
      'write',
      'key',
      'write',
    ]);
    expect(reissueAppKey).toHaveBeenCalledTimes(1);
  });

  it('tells the person when the server refuses it, and its writes why', async () => {
    const store = fakeStore();
    const notifyError = told(store);
    const { app, refuse } = made();
    unsent = new Set([APP]);
    await finishNewApp(store, DRIVE, app);
    const saving = save(store);
    refuse(Object.assign(new AtomicError('Over quota'), { refusal: true }));
    await expect(saving).rejects.toThrow('Over quota');
    expect(writes).toBe(0);
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledOnce());
    expect(notifyError.mock.calls[0][0].message).toContain('Over quota');
  });

  it('is waited for when the person may not write the drive', async () => {
    const store = fakeStore({ mayWrite: false });
    const { app, refuse } = made();
    const finishing = finishNewApp(store, DRIVE, app);
    refuse(new Error('Not allowed'));
    await expect(finishing).rejects.toThrow('Not allowed');
  });
});
