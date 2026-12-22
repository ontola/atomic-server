// @wc-ignore-file
/**
 * The app's first run builds the "Welcome to Atomic" drive with the web's own
 * `startWelcomeDrive`, so the template stays the one source of truth. The app
 * loads this page without a screen (`?welcome=1`), calls
 * `atomicEmbed.startWelcome(id, personalDrive)` and hears the answer on its
 * channel, as `runJavaScript` does not wait for a promise:
 * `{method:'welcomeResult', callId, ok, payload}` where `payload` is the JSON
 * `{drive, landing}` on success, or the error text.
 *
 * The drive's Tasks table gets the practice tasks, as on the web, where the
 * sidebar adds them. They are extra: without them the drive is still made.
 *
 * Everything is written through this page's store to the app's Rust store, so
 * the new drive is a drive of the identity the app made a moment before.
 */
import type { Store } from '@tomic/react';
import {
  newWelcomeDrive,
  startWelcomeDrive,
} from '../helpers/startWelcomeDrive';
import { adoptDriveOf } from './embedStore';

export interface WelcomeDeps {
  store: Pick<Store, 'getResource'> &
    Parameters<typeof startWelcomeDrive>[0] &
    Parameters<typeof adoptDriveOf>[0];
  /** Hands every pending edit to the host. */
  flush: () => Promise<void>;
  post: (message: string) => void;
  build?: typeof startWelcomeDrive;
  addTasks?: (store: Store) => Promise<void>;
}

async function addWelcomeTasks(store: Store): Promise<void> {
  const welcome = newWelcomeDrive.get(store);
  const me = store.getAgent()?.subject;
  if (!welcome || !me) return;
  const { installOnboardingBoard, practiceTasks } =
    await import('./onboardingCall');
  await installOnboardingBoard(
    store,
    me,
    'Getting started',
    practiceTasks(true, true),
    welcome,
  );
  newWelcomeDrive.delete(store);
}

export async function welcomeCall(
  {
    store,
    flush,
    post,
    build = startWelcomeDrive,
    addTasks = addWelcomeTasks,
  }: WelcomeDeps,
  callId: number,
  personalDrive: string,
): Promise<void> {
  let ok = true;
  let payload: string;

  try {
    // The personal drive first, as the page does before it shows anything:
    // the new drive is listed on it, and lists are asked of the current drive.
    await store.getResource(personalDrive);
    await adoptDriveOf(store, personalDrive);

    const result = await build(store, personalDrive);

    await addTasks(store as Store).catch(e =>
      console.warn('Could not add practice tasks', e),
    );
    await flush();
    payload = JSON.stringify(result);
  } catch (e) {
    ok = false;
    payload = e instanceof Error ? e.message : String(e);
  }

  post(JSON.stringify({ method: 'welcomeResult', callId, ok, payload }));
}
