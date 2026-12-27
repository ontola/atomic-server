// @wc-ignore-file
import {
  reissueAppKey,
  revokeAccessAgent,
  server,
  type LocalFirstApp,
  type ReissuedAppKey,
  type Store,
} from '@tomic/react';
import {
  appKeyState,
  appKeyWork,
  handOverAppKey,
  hasPendingAppKey,
  issueKeptAppKey,
  retryPendingAppKeys,
  trackAppKeyWork,
} from './appKeyHandover';

interface AppRef {
  drive: string;
  app: string;
}

const CHECKS = 30;
const CHECK_EVERY = 500;

/**
 * How a server says that it holds no key for an app. There is no code for it,
 * only this text, which its tests check (`an_app_with_no_key_is_told_so` and
 * `an_app_whose_key_is_not_on_this_node_does_not_run`).
 */
const NO_KEY = 'This app has no key of its own';
/** The same, for an app whose rights already name an identity. */
const KEY_NOT_HERE = 'holds no key';

/**
 * After a refused write by an app: does what this device can so that the
 * server holds the app's key. Resolves to whether it does, and the write can go
 * again. Any other refusal is left alone.
 */
export async function recoverAppKey(
  store: Store,
  ref: AppRef,
  refusal: unknown,
): Promise<boolean> {
  const message = refusal instanceof Error ? refusal.message : '';
  if (message.includes(KEY_NOT_HERE)) return resumeAppKey(store, ref);

  return message.includes(NO_KEY) && giveMissingAppKey(store, ref);
}

/**
 * Delivers the key this device made for the app, when a reload came between
 * its rights and the server having it. Never makes a key and takes no rights
 * back: without one of its own here, the key may be on another node, where the
 * app writes with it.
 */
function resumeAppKey(store: Store, ref: AppRef): Promise<boolean> {
  return (
    appKeyWork(store, ref) ?? trackAppKeyWork(store, ref, resume(store, ref))
  );
}

async function resume(store: Store, ref: AppRef): Promise<boolean> {
  if (!(await hasPendingAppKey(store, ref)))
    // Another tab or device may have delivered it meanwhile.
    return (await appKeyState(store, ref))?.state === 'active';

  // It is sent once this page is in sync, which it may not be just after a load.
  return !!(await settledKey(store, ref, () =>
    retryPendingAppKeys(store, ref),
  ));
}

/**
 * Gives an app a key when the server that hosts its drive holds none. That is
 * an app made before any server hosted the drive: its key was never kept (see
 * `handOverAppKey` in `appAgent.ts`), and without one the server refuses all its writes.
 *
 * Only for someone who may write the app, who could give it a key anyway, and
 * never for a packaged app, whose Installation gets its key from the server.
 * Nor for an app whose agent the server knows: that one's key may be on another
 * node, so only a key this device kept is delivered, see {@link resumeAppKey}.
 * The server takes a first key only, so of two devices one wins and the other
 * takes its own key's rights back.
 *
 * The earlier identity loses its rights only when the server takes the new key
 * while this waits for it. A key that arrives later (`startAppKeyRecovery`)
 * leaves that identity in the app's rights: its secret was never kept, so
 * nobody can use it. An app that is open then reloads once.
 *
 * Resolves to whether the server holds a key now.
 */
export function giveMissingAppKey(store: Store, ref: AppRef): Promise<boolean> {
  return (
    appKeyWork(store, ref) ?? trackAppKeyWork(store, ref, give(store, ref))
  );
}

/**
 * Gives an app made by `createLocalFirstApp` its key while it is open already.
 * Rejects with the reason when the server refuses the app. When it is cut off
 * (the page closes, the connection drops) the app gets its key later: the same
 * one when the app names it already, and else a new one at its next write, see
 * {@link recoverAppKey}.
 */
export function giveFirstAppKey(
  store: Store,
  drive: string,
  created: LocalFirstApp,
): Promise<boolean> {
  const ref = { drive, app: created.app };

  return trackAppKeyWork(
    store,
    ref,
    issueKeptAppKey(store, drive, created.deliver).then(key =>
      settle(store, ref, { ...key, previous: [] }),
    ),
  );
}

/**
 * Resolves when nothing this page still has to send stands in the way of a
 * write by the app: its key while that is being made, and else the app itself
 * and `subjects` when they were made on this device and the server has not
 * seen them yet (a reload cut {@link giveFirstAppKey} off). Rejects with the
 * server's refusal of them.
 */
export async function appDelivered(
  store: Store,
  ref: AppRef,
  subjects: (string | undefined)[] = [],
): Promise<void> {
  const work = appKeyWork(store, ref);

  if (work) {
    await work;

    return;
  }

  await store.outbox.whenHydrated();

  for (const subject of new Set([ref.app, ...subjects])) {
    if (subject && store.outbox.getEntry(subject)?.signedGenesis)
      await (await store.getResource(subject)).save();
  }
}

async function give(store: Store, ref: AppRef): Promise<boolean> {
  if (store.noServer || store.isUnhostedDrive(ref.drive)) return false;
  const app = await store.getResource(ref.app);
  const [mayWrite] = await app.canWrite(store.getAgent()?.subject);
  if (!mayWrite || app.hasClasses(server.classes.installation)) return false;

  const before = await appKeyState(store, ref);
  if (before?.state !== 'missing') return before?.state === 'active';

  // One made before a reload, that did not reach the server yet.
  await retryPendingAppKeys(store, ref).catch(() => undefined);
  const resumed = await appKeyState(store, ref);
  if (resumed?.state !== 'missing') return resumed?.state === 'active';
  if (resumed.knownAgent) return resume(store, ref);

  const key = await issueKeptAppKey(store, ref.drive, beforeGrant =>
    reissueAppKey(store, ref, beforeGrant),
  );

  return key ? await settle(store, ref, key) : false;
}

/** Hands `key` over and takes back the rights of the keys that lost. */
async function settle(
  store: Store,
  ref: AppRef,
  key: ReissuedAppKey,
): Promise<boolean> {
  // A failed delivery is kept and retried, so only the server's answer counts.
  const taken = await handOverAppKey(store, {
    ...ref,
    secret: key.secret,
    agent: key.agent,
  }).catch(() => false);
  const holder = taken ? key.agent : await settledKey(store, ref);
  if (!holder) return false;

  const replaced = holder === key.agent ? key.previous : [key.agent];
  for (const agent of replaced)
    await revokeAccessAgent(store, agent, [ref.app]);

  return true;
}

/** The agent whose key the server took, once it has taken one. */
async function settledKey(
  store: Store,
  ref: AppRef,
  beforeCheck?: () => Promise<unknown>,
): Promise<string | undefined> {
  for (let check = 0; check < CHECKS; check++) {
    if (check) await new Promise(resolve => setTimeout(resolve, CHECK_EVERY));
    await beforeCheck?.().catch(() => undefined);
    const now = await appKeyState(store, ref).catch(() => undefined);
    if (now?.state === 'active') return now.agent;
    if (now?.state === 'revoked') return undefined;
  }

  return undefined;
}
