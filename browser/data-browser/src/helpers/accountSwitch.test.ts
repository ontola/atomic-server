import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { Agent, type Store } from '@tomic/react';
import type { AgentSetting } from './agentSettings';

/** In-memory IndexedDB. `failSwap` is a transaction that does not commit. */
const db = new Map<string, unknown>();
const idb = { failSwap: false };

vi.mock('idb-keyval', () => ({
  get: async (key: string) => db.get(key),
  set: async (key: string, value: unknown) => void db.set(key, value),
  setMany: async (entries: [string, unknown][]) => {
    if (idb.failSwap) throw new Error('disk full');
    entries.forEach(([key, value]) => db.set(key, value));
  },
  update: async (key: string, change: (old: unknown) => unknown) =>
    void db.set(key, change(db.get(key))),
  del: async (key: string) => void db.delete(key),
  keys: async () => [...db.keys()],
}));

const node = {
  adoptAgentOnDevice: vi.fn(async () => undefined),
  adoptKeptAgentOnDevice: vi.fn(async () => true),
  forgetAgentOnDevice: vi.fn(async () => undefined),
};
vi.mock('./adoptAgent', () => ({
  adoptAgentOnDevice: (...args: []) => node.adoptAgentOnDevice(...args),
  adoptKeptAgentOnDevice: (...args: []) => node.adoptKeptAgentOnDevice(...args),
  forgetAgentOnDevice: (...args: []) => node.forgetAgentOnDevice(...args),
}));
vi.mock('./clientDbMode', () => ({ isClientDbEnabled: () => false }));
vi.mock('../chunks/AppPage/viewFiles', () => ({
  readViewFile: async () => null,
}));

/** The account service: one cookie, and what it knows of each account. */
const service = {
  up: true,
  cookie: undefined as string | undefined,
  backups: {} as Record<string, string>,
  calls: [] as string[],
};

async function serviceFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const path = new URL(String(input)).pathname;
  service.calls.push(path);
  if (!service.up) throw new TypeError('offline');
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  if (path.endsWith('/logout')) {
    service.cookie = undefined;

    return json({});
  }

  if (!service.cookie || init?.credentials !== 'include')
    return json({ error: 'signed out' }, 401);
  if (path.endsWith('/me')) return json({ email: service.cookie });

  if (path.endsWith('/recovery-secret'))
    return json({
      agent_subject: service.backups[service.cookie],
      owner_email: service.cookie,
    });

  return json([]);
}

function memoryStorage(): Storage {
  const values = new Map<string, string>();

  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, String(value)),
    removeItem: key => void values.delete(key),
    clear: () => values.clear(),
    key: index => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

const PORTAL = 'https://portal.example';
const replace = vi.fn();
const windowListeners = new Map<string, (event: unknown) => void>();

/** A page load: fresh modules over what the browser stored. */
async function load() {
  vi.resetModules();
  windowListeners.clear();

  return {
    ...(await import('./accountSwitch')),
    ...(await import('./agentStorage')),
    ...(await import('./managed/reconcile')),
    ...(await import('./managed/binding')),
    ...(await import('./driveStorage')),
    ...(await import('./deviceLock')),
    ...(await import('./agentSettings')),
  };
}

type App = Awaited<ReturnType<typeof load>>;
let app: App;

async function newAccount() {
  const keys = await Agent.generateKeyPair();
  const subject = `did:ad:agent:${keys.publicKey}`;

  return { subject, secret: Agent.buildSecret(keys.privateKey, subject) };
}

/** What a switch needs of the Store. `unhosted`: agents no server knows. */
function storeOf(subject?: string, unhosted: string[] = []) {
  return {
    getAgent: () => (subject ? { subject } : undefined),
    getResourceLoading: () => ({
      get: (property: string) =>
        property.endsWith('/name') ? 'Robin' : undefined,
    }),
    flushScheduledSaves: vi.fn(async () => undefined),
    hasUnstoredEdits: vi.fn(() => false),
    outbox: {
      whenHydrated: async () => undefined,
      flush: vi.fn(async () => undefined),
    },
    isUnhostedDrive: (s: string) => unhosted.includes(s),
  };
}

const asStore = (store: ReturnType<typeof storeOf>) =>
  store as unknown as Store;

const same = (a: string | undefined, b: string) =>
  a?.replace(/^(did:ad|atomic):/, '') === b.replace(/^(did:ad|atomic):/, '');

let a: Awaited<ReturnType<typeof newAccount>>;
let b: Awaited<ReturnType<typeof newAccount>>;

beforeEach(async () => {
  db.clear();
  idb.failSwap = false;
  Object.values(node).forEach(mock => mock.mockClear());
  node.adoptKeptAgentOnDevice.mockResolvedValue(true);
  Object.assign(service, { up: true, cookie: undefined, backups: {} });
  service.calls = [];
  replace.mockReset();
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('sessionStorage', memoryStorage());
  vi.stubGlobal('document', { cookie: '', addEventListener: () => undefined });
  vi.stubGlobal('window', {
    location: {
      origin: 'https://portal.example',
      hostname: 'portal.example',
      href: 'https://portal.example/app/settings',
      pathname: '/app/settings',
      replace,
    },
    localStorage,
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      windowListeners.set(type, listener),
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  });
  vi.stubGlobal('fetch', vi.fn(serviceFetch));
  vi.stubEnv('VITE_MANAGED_API_BASE', `${PORTAL}/api`);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  [a, b] = [await newAccount(), await newAccount()];
  app = await load();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Signed in as `b`, with `a` kept: what "Add account" and a sign-in leave. */
async function twoAccounts() {
  await app.saveAgentToIDB(a.secret);
  app.driveStorage.set('did:ad:drive-a');
  await app.addAccount(asStore(storeOf(a.subject)));
  app = await load();
  await app.saveAgentToIDB(b.secret);
  app.driveStorage.set('did:ad:drive-b');
  replace.mockReset();
}

const active = () => app.readStoredAgentSubject();
const kept = async () => (await app.listKeptAccounts()).map(k => k.subject);

describe('switching accounts', () => {
  it('signs the device out to add an account, and keeps the current one', async () => {
    await app.saveAgentToIDB(a.secret);
    await app.addAccount(asStore(storeOf(a.subject)));

    expect(await active()).toBeUndefined();
    expect(replace).toHaveBeenCalledWith('/app/welcome?step=signin');
    const [entry] = await app.listKeptAccounts();
    expect(same(entry.subject, a.subject)).toBe(true);
    expect(entry.details?.name).toBe('Robin');
    // The key stays non-extractable: no readable secret anywhere.
    expect(entry.secret).toBeUndefined();
    const { privateKey } = JSON.parse(atob(a.secret)) as { privateKey: string };
    expect(JSON.stringify([...db.values()])).not.toContain(privateKey);
  });

  it('switches both ways, each time to the drive that account had open', async () => {
    await twoAccounts();

    await app.switchAccount(asStore(storeOf(b.subject)), a.subject);
    app = await load();
    expect(same(await active(), a.subject)).toBe(true);
    expect((await kept()).map(k => same(k, b.subject))).toEqual([true]);
    expect(app.driveStorage.get()).toBe('did:ad:drive-a');
    expect(replace).toHaveBeenCalledWith('/');
    // A working key, not only a record.
    expect(same((await app.getAgentFromIDB())?.subject, a.subject)).toBe(true);

    await app.switchAccount(asStore(storeOf(a.subject)), b.subject);
    app = await load();
    expect(same(await active(), b.subject)).toBe(true);
    expect(app.driveStorage.get()).toBe('did:ad:drive-b');
  });

  it('stores pending edits as the account that made them first', async () => {
    await twoAccounts();
    const store = storeOf(b.subject);
    store.outbox.flush.mockImplementation(async () => {
      expect(same(await active(), b.subject)).toBe(true);
    });
    await app.switchAccount(asStore(store), a.subject);
    expect(store.flushScheduledSaves).toHaveBeenCalled();
    expect(store.outbox.flush).toHaveBeenCalled();
  });

  it('stays when an edit is not stored yet', async () => {
    await twoAccounts();
    const store = storeOf(b.subject);
    store.hasUnstoredEdits.mockReturnValue(true);

    await expect(
      app.switchAccount(asStore(store), a.subject),
    ).rejects.toThrow();
    expect(same(await active(), b.subject)).toBe(true);
    expect(replace).not.toHaveBeenCalled();
  });

  it('stays, with both keys, when the swap fails', async () => {
    await twoAccounts();
    idb.failSwap = true;

    await expect(
      app.switchAccount(asStore(storeOf(b.subject)), a.subject),
    ).rejects.toThrow('disk full');
    expect(same(await active(), b.subject)).toBe(true);
    expect((await kept()).map(k => same(k, a.subject))).toEqual([true]);
    expect(app.driveStorage.get()).toBe('did:ad:drive-b');
    expect(replace).not.toHaveBeenCalled();
    // The node had switched already, and goes back.
    expect(
      same(
        (node.adoptKeptAgentOnDevice.mock.lastCall as unknown as [string])[0],
        b.subject,
      ),
    ).toBe(true);
  });

  it('asks for a sign-in when the desktop node holds no secret', async () => {
    await twoAccounts();
    node.adoptKeptAgentOnDevice.mockResolvedValue(false);

    await expect(
      app.switchAccount(asStore(storeOf(b.subject)), a.subject),
    ).rejects.toBeInstanceOf(app.SignInNeededError);
    expect(same(await active(), b.subject)).toBe(true);
  });

  it('opens an identity the reconcile gate set aside, which has no details', async () => {
    await app.saveAgentToIDB(a.secret);
    await app.archiveStoredAgent(a.subject);
    await app.saveAgentToIDB(b.secret);

    await app.switchAccount(asStore(storeOf(b.subject)), a.subject);
    expect(same(await active(), a.subject)).toBe(true);
  });

  it('keeps the sealed secret of a guest that has no backup yet', async () => {
    await app.keepSecretForBackup(a.secret);
    await twoAccounts();
    // Signing in as another account drops the active copy, not the kept one.
    expect(await app.readSecretForBackup(a.subject)).toBeUndefined();

    await app.switchAccount(asStore(storeOf(b.subject)), a.subject);
    expect(await app.readSecretForBackup(a.subject)).toBe(a.secret);
  });
});

describe('leaving an account behind', () => {
  it('removes a kept account, here and in the node', async () => {
    await twoAccounts();
    const [entry] = await app.listKeptAccounts();
    await app.removeAccount(entry);

    expect(await kept()).toEqual([]);
    expect(same(await active(), b.subject)).toBe(true);
    expect(node.forgetAgentOnDevice).toHaveBeenCalledWith(entry.subject);
  });

  it('signing out removes every copy of that key, and only that one', async () => {
    await twoAccounts();
    await app.archiveStoredAgent(b.subject);
    await app.saveAgentToIDB(undefined);

    expect(await active()).toBeUndefined();
    const left = await app.readPreviousIdentities();
    expect(left.map(k => same(k.subject, a.subject))).toEqual([true]);
  });

  it('locking covers the kept accounts', async () => {
    await twoAccounts();
    await app.lockAllAccounts(asStore(storeOf(b.subject)));

    expect(await active()).toBeUndefined();
    expect(await kept()).toEqual([]);
  });

  it('a kept account whose own lock is due cannot be switched to', async () => {
    await twoAccounts();
    const [stored] = await kept();
    app.setLockPolicy(stored, 'idle-15m');
    app.clearHeartbeat();

    await expect(
      app.switchAccount(asStore(storeOf(b.subject)), a.subject),
    ).rejects.toBeInstanceOf(app.SignInNeededError);
    expect(await kept()).toEqual([]);
    expect(same(await active(), b.subject)).toBe(true);
  });

  it('a lock never drops a key that may exist nowhere else', async () => {
    await app.keepSecretForBackup(a.secret);
    await twoAccounts();
    await app.lockAllAccounts(asStore(storeOf(b.subject)));

    expect(await kept()).toHaveLength(1);
  });

  describe('an entry from before accounts could be switched', () => {
    const lockAll = async (
      details?: object,
      localOnlyDrives: string[] = [],
    ) => {
      await app.saveAgentToIDB(a.secret);
      const record = db.get('atomic.agent');
      const subject = (await active())!;
      await app.saveAgentToIDB(b.secret);
      db.set('atomic.previousIdentities', [
        { subject, savedAt: 1, record, localOnlyDrives, details },
      ]);
      const store = asStore(storeOf(b.subject));
      const [entry] = await app.listKeptAccounts();
      const warns = app.mayBeOnlyCopy(store, entry);
      await app.lockAllAccounts(store);

      return { warns, left: (await kept()).length };
    };

    it('stays at a lock when it does not say what it was', async () => {
      expect(await lockAll()).toEqual({ warns: true, left: 1 });
      expect(await lockAll({})).toEqual({ warns: true, left: 1 });
    });

    it('stays at a lock when it had unhosted drives', async () => {
      expect(await lockAll({ name: 'Robin' }, ['did:ad:notes'])).toEqual({
        warns: true,
        left: 1,
      });
    });

    it('is dropped when it is an account with details', async () => {
      expect(await lockAll({ name: 'Robin' })).toEqual({
        warns: false,
        left: 0,
      });
    });
  });
});

describe('the desktop node after a switch that was cut off', () => {
  const adopt = node.adoptKeptAgentOnDevice as unknown as Mock<
    (subject: string, kept: string[]) => Promise<boolean>
  >;

  beforeEach(async () => {
    await twoAccounts();
    adopt.mockClear();
    vi.mocked(console.warn).mockClear();
    Object.assign(window, { __TAURI_INTERNALS__: {} });
  });
  afterEach(() => vi.useRealTimers());

  it('acts as the active account again', async () => {
    // The node took over a, and the app stopped before the window did.
    idb.failSwap = true;
    adopt.mockImplementationOnce(async () => {
      adopt.mockRejectedValueOnce(new Error('stopped'));

      return true;
    });
    await expect(
      app.switchAccount(asStore(storeOf(b.subject)), a.subject),
    ).rejects.toThrow();
    adopt.mockClear();
    app = await load();

    await app.realignNode();
    const both = (await app.readPreviousIdentities()).map(k => k.subject);
    expect(both).toHaveLength(2);
    expect(adopt).toHaveBeenCalledExactlyOnceWith(await active(), both);
  });

  it('waits for a node that is still starting', async () => {
    vi.useFakeTimers();
    adopt.mockRejectedValueOnce(new Error('not finished starting up'));
    const done = app.realignNode();
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(adopt).toHaveBeenCalledTimes(2);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('takes a node without that secret for an answer', async () => {
    adopt.mockResolvedValue(false);
    await app.realignNode();
    expect(adopt).toHaveBeenCalledOnce();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('does nothing in the browser, signed out, or with one account', async () => {
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    await app.realignNode();
    Object.assign(window, { __TAURI_INTERNALS__: {} });
    await app.removeAccount((await app.listKeptAccounts())[0]);
    await app.realignNode();
    await app.saveAgentToIDB(undefined);
    await app.realignNode();
    expect(adopt).not.toHaveBeenCalled();
  });
});

describe('the AI key and tools', () => {
  const KEY = 'atomic.ai.openrouter-api-key';
  const SKILLS = 'atomic.ai.user-skills';
  const put = (key: string, value: unknown) =>
    localStorage.setItem(key, JSON.stringify(value));
  const of = (key: AgentSetting, agent?: string) =>
    JSON.parse(localStorage.getItem(app.agentSettingKey(key, agent)) ?? 'null');
  const skill = (id: string) => ({ meta: { id }, content: id });

  it('of before the update go to the first account to sign in, once', async () => {
    put(KEY, 'key-of-a');
    put(SKILLS, [skill('one')]);
    await twoAccounts();

    expect(of(KEY, a.subject)).toBe('key-of-a');
    expect(of(SKILLS, a.subject)).toEqual([skill('one')]);
    expect(of(KEY, b.subject)).toBeNull();
    expect(of(SKILLS, b.subject)).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('set while signed out add to what the account has', async () => {
    put(app.agentSettingKey(KEY, a.subject), 'own');
    put(app.agentSettingKey(SKILLS, a.subject), [skill('one')]);
    put(KEY, 'signed-out');
    put(SKILLS, [skill('one'), skill('two')]);
    await app.saveAgentToIDB(a.secret);

    expect(of(KEY, a.subject)).toBe('own');
    expect(of(SKILLS, a.subject)).toEqual([skill('one'), skill('two')]);
    expect(localStorage.getItem(SKILLS)).toBeNull();
  });

  it('of a guest are copied, and the guest keeps them', () => {
    put(app.agentSettingKey(KEY, a.subject), 'guest');
    app.carryGuestSettings(a.subject, b.subject);

    expect(of(KEY, b.subject)).toBe('guest');
    expect(of(KEY, a.subject)).toBe('guest');
  });

  it('stay when storage is full', async () => {
    put(KEY, 'key-of-a');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const setItem = localStorage.setItem;

    localStorage.setItem = () => {
      throw new Error('full');
    };

    app.claimSignedOutSettings(a.subject);
    localStorage.setItem = setItem;

    expect(of(KEY)).toBe('key-of-a');
  });

  it('are one set for every spelling of an agent', () => {
    expect(
      app.agentSettingKey(KEY, a.subject.replace('did:ad:', 'atomic:')),
    ).toBe(app.agentSettingKey(KEY, a.subject));
  });

  it('a switch drops an OpenRouter sign-in under way', async () => {
    await twoAccounts();
    localStorage.setItem('atomic.ai.openrouter-code-verifier', 'v');
    await app.switchAccount(asStore(storeOf(b.subject)), a.subject);
    expect(
      localStorage.getItem('atomic.ai.openrouter-code-verifier'),
    ).toBeNull();
  });
});

describe('the atomic.place session', () => {
  beforeEach(async () => {
    await app.saveAgentToIDB(a.secret);
    service.cookie = 'a@example.com';
    const subject = (await active())!;
    service.backups['a@example.com'] = subject;
    app.writeManagedAccountBinding('a@example.com', subject);
  });

  it('ends with the account, so the gate has nothing to reconcile', async () => {
    await app.addAccount(asStore(storeOf(a.subject)));
    expect(service.cookie).toBeUndefined();
    expect(app.readManagedAccountBinding()).toBeNull();

    app = await load();
    await app.saveAgentToIDB(b.secret);
    expect(await app.evaluateIdentityReconciliation(b.subject)).toEqual({
      ok: true,
      managedAccount: null,
    });

    // Back: the binding returns, so its own sign-in can bring the session back.
    await app.switchAccount(asStore(storeOf(b.subject)), a.subject);
    expect(app.readManagedAccountBinding()?.owner_email).toBe('a@example.com');
  });

  it('is never answered for the next account when it could not be ended', async () => {
    service.up = false;
    await app.addAccount(asStore(storeOf(a.subject)));
    expect(service.cookie).toBe('a@example.com');

    // Still offline: no account, rather than the wrong one.
    app = await load();
    await app.saveAgentToIDB(b.secret);
    const none = { ok: true, managedAccount: null };
    expect(await app.evaluateIdentityReconciliation(b.subject)).toEqual(none);

    // Back online: ended before the first question.
    service.up = true;
    app = await load();
    expect(await app.evaluateIdentityReconciliation(b.subject)).toEqual(none);
    expect(service.cookie).toBeUndefined();
  });

  it('asks no service when there is none', async () => {
    vi.stubEnv('VITE_MANAGED_API_BASE', '');
    vi.stubEnv('VITE_DEFAULT_ACCOUNT_PORTAL', '');
    localStorage.clear();
    app = await load();
    service.calls = [];
    await app.addAccount(asStore(storeOf(a.subject)));

    expect(service.calls).toEqual([]);
    expect(replace).toHaveBeenCalled();
  });
});

describe('another tab', () => {
  it('stores what is being typed and starts over as the active account', async () => {
    await twoAccounts();
    const other = storeOf(b.subject);
    app.followAccountSwitches(asStore(other));
    await app.switchAccount(asStore(storeOf(b.subject)), a.subject);
    replace.mockReset();

    windowListeners.get('storage')?.({ key: 'unrelated' });
    expect(other.flushScheduledSaves).not.toHaveBeenCalled();

    windowListeners.get('storage')?.({ key: 'atomic.accountSwitch' });
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
    expect(other.flushScheduledSaves).toHaveBeenCalledOnce();
  });
});
