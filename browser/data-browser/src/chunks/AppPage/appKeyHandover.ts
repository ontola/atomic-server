// @wc-ignore-file
import { del, entries, set } from 'idb-keyval';
import {
  Agent,
  core,
  errorMessageFromResponse,
  isDefiniteRefusal,
  isNotFound,
  signRequest,
  StoreEvents,
  type BeforeAppGrant,
  type Store,
} from '@tomic/react';
import { namesAgent } from '@helpers/extensions/viewPolicy';
import {
  getOrCreateSessionDbKey,
  getSessionDbKey,
} from '../../helpers/localDbKey';

const PREFIX = 'atomic.app-key-handover.';
const PROTOCOL = 'initialize-only-v1';
/** How long a key that the app does not name is kept: its rights may still come. */
const UNNAMED_FOR = 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();
interface PendingKey {
  version: 1;
  id: string;
  owner: string;
  endpoint: string;
  drive: string;
  app: string;
  iv: Uint8Array<ArrayBuffer>;
  encrypted: ArrayBuffer;
  /** When it was kept. Older records do not say. */
  made?: number;
}
type Delivered = Pick<PendingKey, 'drive' | 'app'>;
/** With `agent`, keeping the same key again replaces the record it has. */
type NewKey = Delivered & { secret: string; agent?: string };
const listeners = new WeakMap<Store, Set<(app: Delivered) => void>>();
const working = new WeakMap<Store, Map<string, Promise<boolean>>>();
const wakeups = new WeakMap<Store, () => void>();
/** Records of keys that this page is still giving their rights. */
const issuing = new Set<string>();

const workId = ({ drive, app }: Delivered) => JSON.stringify([drive, app]);

/** What this page is doing to give the app a key, if anything. Resolves to
 *  whether the server holds one then. */
export function appKeyWork(
  store: Store,
  app: Delivered,
): Promise<boolean> | undefined {
  return working.get(store)?.get(workId(app));
}

/**
 * Registers `work` as {@link appKeyWork}, so an app gets one key however many
 * of its writes ask for it. Those writes wait for it, so a key delivered
 * meanwhile does not reload the open app.
 */
export function trackAppKeyWork(
  store: Store,
  app: Delivered,
  work: Promise<boolean>,
): Promise<boolean> {
  let all = working.get(store);
  if (!all) working.set(store, (all = new Map()));
  const requests = all;
  const id = workId(app);
  const tracked = work.finally(() => requests.delete(id));
  requests.set(id, tracked);

  return tracked;
}

function endpoint(store: Store): string {
  return `${store.getServerUrl().replace(/\/$/, '')}/app-agent`;
}

function contextMatches(store: Store, pending: PendingKey): boolean {
  return (
    !store.noServer &&
    store.getAgent()?.subject === pending.owner &&
    endpoint(store) === pending.endpoint
  );
}

function ready(store: Store): boolean {
  if (store.noServer) return false;
  const status = store.getSyncStatus();

  return (
    status.serverConnected &&
    !status.syncInProgress &&
    status.pendingDirtyCount === 0
  );
}

function binding(pending: PendingKey): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    JSON.stringify([
      pending.version,
      pending.id,
      pending.owner,
      pending.endpoint,
      pending.drive,
      pending.app,
    ]),
  );
}

async function encryptionKey(raw: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(raw),
    'HKDF',
    false,
    ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('atomic.app-key-handover.v1'),
      info: encoder.encode('pending-app-key'),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const recordId = (agent: string = crypto.randomUUID()) => PREFIX + agent;

/** Never a synced resource: only encrypted, owner-bound browser storage. */
async function keepAppKey(store: Store, options: NewKey): Promise<PendingKey> {
  const owner = store.getAgent()?.subject;
  if (!owner) throw new Error('Sign in to give an app its key');
  const pending: PendingKey = {
    version: 1,
    id: recordId(options.agent),
    owner,
    endpoint: endpoint(store),
    drive: options.drive,
    app: options.app,
    iv: crypto.getRandomValues(new Uint8Array(12)),
    encrypted: new ArrayBuffer(0),
    made: Date.now(),
  };
  const key = await encryptionKey(await getOrCreateSessionDbKey(owner));
  pending.encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: pending.iv, additionalData: binding(pending) },
    key,
    encoder.encode(options.secret),
  );
  await set(pending.id, pending);

  return pending;
}

/**
 * Every key of an app that a server is to hold is made in here. Runs `issue`,
 * which makes the key (with or without the app) and gives it rights on the
 * app, and keeps that key here from before it has any. So when the server
 * knows the key, this device still has it, also after a reload halfway: then
 * `startAppKeyRecovery` delivers it. `handOverAppKey` is still the next step.
 */
export async function issueKeptAppKey<K>(
  store: Store,
  drive: string,
  issue: (beforeGrant?: BeforeAppGrant) => Promise<K>,
): Promise<K> {
  // No server takes a key from here, see `handOverAppKey` in `appAgent.ts`.
  if (store.noServer || store.isUnhostedDrive(drive)) return issue();
  let kept: { app: string; agent: string } | undefined;

  try {
    return await issue(async ({ app, subject, secret }) => {
      kept = { app, agent: subject };
      issuing.add(recordId(subject));
      await keepAppKey(store, { ...kept, drive, secret });
    });
  } catch (error) {
    // A grant that is only queued still goes out later, and needs the key then.
    if (
      kept &&
      (isDefiniteRefusal(error) ||
        !(await appNames(store, kept.app, kept.agent).catch(() => false)))
    )
      await del(recordId(kept.agent));
    throw error;
  } finally {
    if (kept) issuing.delete(recordId(kept.agent));
  }
}

/** Whether the app's rights name `agent`, as far as this device knows. */
async function appNames(
  store: Store,
  app: string,
  agent: string,
): Promise<boolean> {
  const resource = await store.getResource(app);
  if (resource.error) throw resource.error;

  return namesAgent(resource.get(core.properties.write), agent);
}

/** Whether the app was deleted or is unknown to its server. Any other error, such
 *  as a lost connection, is no answer. */
async function isGone(store: Store, app: string): Promise<boolean> {
  return isNotFound((await store.getResource(app)).error);
}

/**
 * Resolves to whether the server took the key now; otherwise it is refused for
 * good or `startAppKeyRecovery` tries again.
 */
export async function handOverAppKey(
  store: Store,
  options: NewKey,
): Promise<boolean> {
  // Persist before the first request: a reload or a lost response must not
  // discard the only copy that can complete this installation.
  const pending = await keepAppKey(store, options);

  try {
    return await deliver(store, pending, options.secret, true);
  } finally {
    wakeups.get(store)?.();
  }
}

interface Handover {
  handover?: string;
  state?: 'missing' | 'active' | 'revoked';
  agent?: string;
  /** While the key is missing: the agent the app was issued, if the server
   *  knows one. Its key may be elsewhere. Older servers do not say. */
  knownAgent?: string;
  /** What the server says to a write by the app then. */
  refusal?: string;
}

async function probe(
  store: Store,
  { drive, app }: Delivered,
): Promise<Handover | null> {
  const query = new URL(endpoint(store));
  query.searchParams.set('drive', drive);
  query.searchParams.set('app', app);
  query.searchParams.set('handover', 'true');
  const response = await fetch(query.href, {
    headers: await signRequest(query.href, store.getAgent()!, {}),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok)
    throw new Error('App identity handover is waiting for this node.');

  return await response.json();
}

/** Whether the server has a key for this app. Undefined when it cannot say. */
export async function appKeyState(
  store: Store,
  app: Delivered,
): Promise<Omit<Handover, 'handover'> | undefined> {
  if (store.noServer || store.isUnhostedDrive(app.drive)) return undefined;
  const answer = await probe(store, app);

  return answer?.handover === PROTOCOL ? answer : undefined;
}

async function deliver(
  store: Store,
  pending: PendingKey,
  secret: string,
  initial = false,
): Promise<boolean> {
  if (!contextMatches(store, pending) || !ready(store)) return false;
  const agent = store.getAgent()!;
  const appAgent = await Agent.fromSecret(secret);

  // The server takes a key whether or not the app names it, and then no other.
  // So one whose rights did not arrive is not sent.
  if (!initial) {
    if (store.outbox.hasPending(pending.app)) return false;

    if (await isGone(store, pending.app)) {
      if (contextMatches(store, pending)) await del(pending.id);

      return false;
    }

    if (!(await appNames(store, pending.app, appAgent.subject ?? ''))) {
      if (Date.now() - pending.made! > UNNAMED_FOR) await del(pending.id);

      return false;
    }
  }

  // Old nodes silently ignore unknown POST fields. Never replay a secret to
  // one: it could overwrite a replacement or resurrect a revoked identity. A
  // key that was just made replaces none, so it goes without asking.
  const capability = initial ? undefined : await probe(store, pending);
  if (capability?.handover !== PROTOCOL && !initial)
    throw new Error('Update this node to resume app identity handovers.');

  if (
    capability?.state === 'revoked' ||
    (capability?.state === 'active' && capability.agent !== appAgent.subject)
  ) {
    await del(pending.id);

    return false;
  }

  if (!contextMatches(store, pending) || !ready(store)) return false;
  const payload = JSON.stringify({
    drive: pending.drive,
    app: pending.app,
    secret,
    initializeOnly: true,
  });
  const headers = await signRequest(
    pending.endpoint,
    agent,
    {},
    { method: 'POST', body: payload },
  );
  if (!contextMatches(store, pending) || !ready(store)) return false;
  const response = await fetch(pending.endpoint, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: payload,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 409) {
    await del(pending.id);

    return false;
  }

  if (!response.ok)
    throw new Error(
      errorMessageFromResponse(await response.text(), response.status),
    );
  await del(pending.id);
  // It takes no other key for this app now, so the rest is of no use.
  for (const { id } of await pendingKeys(store, pending)) await del(id);

  // Subscribers reload an open app, which is no use while its writes wait.
  if (!appKeyWork(store, pending) && contextMatches(store, pending)) {
    for (const listener of listeners.get(store) ?? []) listener(pending);
  }

  return true;
}

/** The active owner's handovers to the node they selected at install, of every
 *  app or of `only` one. */
async function pendingKeys(
  store: Store,
  only?: Delivered,
): Promise<PendingKey[]> {
  return (await entries())
    .filter(
      ([id, value]) =>
        typeof id === 'string' &&
        id.startsWith(PREFIX) &&
        value?.version === 1 &&
        value.id === id &&
        contextMatches(store, value) &&
        (!only || workId(value) === workId(only)),
    )
    .map(([, value]) => value as PendingKey);
}

/** Whether this device keeps a key for the app that its server has not taken. */
export async function hasPendingAppKey(
  store: Store,
  app: Delivered,
): Promise<boolean> {
  return (await pendingKeys(store, app)).length > 0;
}

/** Retries {@link pendingKeys}. Resolves to whether to try again later. */
export async function retryPendingAppKeys(
  store: Store,
  only?: Delivered,
): Promise<boolean> {
  if (!store.getAgent() || !ready(store)) return false;
  let retry = false;

  for (const pending of await pendingKeys(store, only)) {
    if (issuing.has(pending.id)) continue;

    // A drive that became device-only after this was queued has no node to
    // receive it; nothing will ever complete it.
    if (store.isUnhostedDrive(pending.drive)) {
      await del(pending.id);
      continue;
    }

    try {
      const rawKey = await getSessionDbKey(pending.owner);
      if (!rawKey) continue; // Signed out/locked: never create a replacement key.
      const key = await encryptionKey(rawKey);
      const plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: pending.iv, additionalData: binding(pending) },
        key,
        pending.encrypted,
      );
      await deliver(store, pending, new TextDecoder().decode(plaintext));
    } catch {
      // Keep the encrypted record. Neither a secret nor an HTTP body belongs
      // in a reconnect log or repeated notification.
      retry = true;
    }
  }

  return retry;
}

export function subscribeAppKeyHandover(
  store: Store,
  listener: (app: Delivered) => void,
): () => void {
  let current = listeners.get(store);
  if (!current) listeners.set(store, (current = new Set()));
  current.add(listener);

  return () => {
    current.delete(listener);
  };
}

/** Startup/reconnect recovery also survives navigation and a full page reload. */
export function startAppKeyRecovery(store: Store): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let stopped = false;
  let again = false;
  let delay = 1000;

  const schedule = () => {
    if (stopped) return;

    if (busy) {
      again = true;

      return;
    }

    clearTimeout(timer);
    timer = setTimeout(run, 0);
  };

  const run = async () => {
    busy = true;
    again = false;
    let retry = true;

    try {
      retry = await retryPendingAppKeys(store);
    } catch {
      /* IDB can be temporarily unavailable. */
    }

    busy = false;
    if (stopped) return;

    if (again) {
      schedule();

      return;
    }

    if (retry) {
      timer = setTimeout(run, delay);
      delay = Math.min(delay * 2, 30_000);
    } else delay = 1000;
  };

  const off = [
    StoreEvents.AgentChanged,
    StoreEvents.ServerURLChanged,
    StoreEvents.ConnectionChanged,
    StoreEvents.SyncStatusChanged,
  ] as const;
  const unsubscribeAll = off.map(event => store.on(event, schedule));
  wakeups.set(store, schedule);
  schedule();

  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribeAll.forEach(unsubscribe => unsubscribe());
    if (wakeups.get(store) === schedule) wakeups.delete(store);
  };
}
