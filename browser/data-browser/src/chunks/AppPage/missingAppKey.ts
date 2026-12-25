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
 * Gives an app a key when the server that hosts its drive holds none. That is
 * an app made before any server hosted the drive: its key was never kept (see
 * `handOverAppKey` in `appAgent.ts`), and without one the server refuses all its writes.
 *
 * Only for someone who may write the app, who could give it a key anyway, and
 * never for a packaged app, whose Installation gets its key from the server.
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
 * (the page closes, the connection drops) the app is as one whose key is gone:
 * its next write gives it one, see {@link giveMissingAppKey}.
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
    created.deliver().then(key => settle(store, ref, { ...key, previous: [] })),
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

  const key = await reissueAppKey(store, ref);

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
): Promise<string | undefined> {
  for (let check = 0; check < CHECKS; check++) {
    if (check) await new Promise(resolve => setTimeout(resolve, CHECK_EVERY));
    const now = await appKeyState(store, ref).catch(() => undefined);
    if (now?.state === 'active') return now.agent;
    if (now?.state === 'revoked') return undefined;
  }

  return undefined;
}
