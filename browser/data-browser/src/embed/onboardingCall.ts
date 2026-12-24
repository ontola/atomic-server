// @wc-ignore-file
/**
 * The practice tasks for an account that has none, asked for by the app's own
 * My tasks panel (`atomicEmbed.startOnboarding()`). The web's helpers make the
 * board, so its texts and rules stay in one place. The answer comes on the
 * channel, as `runJavaScript` does not wait for a promise:
 * `{method:'onboardingInstalled', ok, error?}`.
 */
import type { Store } from '@tomic/react';
import { practiceTasks } from '../components/SideBar/GettingStartedPanel';
import { installOnboardingBoard } from '../helpers/tasks/onboardingBoard';

export { installOnboardingBoard, practiceTasks };

export interface OnboardingDeps {
  store: Store;
  /** Hands every pending edit to the host. */
  flush: () => Promise<void>;
  post: (message: string) => void;
  install?: typeof installOnboardingBoard;
}

export async function onboardingCall({
  store,
  flush,
  post,
  install = installOnboardingBoard,
}: OnboardingDeps): Promise<void> {
  let error: string | undefined;

  try {
    const me = store.getAgent()?.subject;
    if (!me) throw new Error('Sign in to add practice tasks.');
    await install(store, me, 'Getting started', practiceTasks(false, true));
    await flush();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  post(
    JSON.stringify({
      method: 'onboardingInstalled',
      ok: error === undefined,
      ...(error === undefined ? {} : { error }),
    }),
  );
}
