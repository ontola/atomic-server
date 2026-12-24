// @wc-ignore-file
import {
  reissueAppKey,
  revokeAccessAgent,
  server,
  type Store,
} from '@tomic/react';
import { appKeyState, handOverAppKey } from './appKeyHandover';

interface AppRef {
  drive: string;
  app: string;
}

const CHECKS = 30;
const CHECK_EVERY = 500;
const running = new WeakMap<Store, Map<string, Promise<boolean>>>();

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
  let requests = running.get(store);
  if (!requests) running.set(store, (requests = new Map()));
  const id = JSON.stringify([ref.drive, ref.app]);
  let request = requests.get(id);

  if (!request) {
    request = give(store, ref).finally(() => requests.delete(id));
    requests.set(id, request);
  }

  return request;
}

async function give(store: Store, ref: AppRef): Promise<boolean> {
  if (store.noServer || store.isUnhostedDrive(ref.drive)) return false;
  const app = await store.getResource(ref.app);
  const [mayWrite] = await app.canWrite(store.getAgent()?.subject);
  if (!mayWrite || app.hasClasses(server.classes.installation)) return false;

  const before = await appKeyState(store, ref);
  if (before?.state !== 'missing') return before?.state === 'active';

  const key = await reissueAppKey(store, ref);
  if (!key) return false;

  // A failed delivery is kept and retried (not quietly), so only the server's
  // answer counts.
  await handOverAppKey(store, {
    ...ref,
    secret: key.secret,
    quiet: true,
  }).catch(() => {});
  const holder = await settledKey(store, ref);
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
