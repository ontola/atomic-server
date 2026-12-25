// @wc-ignore-file
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import type { installOnboardingBoard } from '../helpers/tasks/onboardingBoard';
import { onboardingCall } from './onboardingCall';
import { showAppAI } from './settings';

vi.mock('../components/SideBar/GettingStartedPanel', () => ({
  practiceTasks: (workspace: boolean, ai: boolean) => [{ workspace, ai }],
}));
vi.mock('../helpers/tasks/onboardingBoard', () => ({}));

const storeOf = (subject?: string) =>
  ({ getAgent: () => (subject ? { subject } : undefined) }) as Store;

type Install = typeof installOnboardingBoard;
const board = { table: 'board', rows: {}, inDocument: false };

async function run(store: Store, install = vi.fn<Install>(async () => board)) {
  const log: unknown[] = [];
  await onboardingCall({
    store,
    install: (...args) => {
      log.push('install');

      return install(...args);
    },
    flush: async () => void log.push('flush'),
    post: m => log.push(JSON.parse(m)),
  });

  return { log, install };
}

describe('onboardingCall', () => {
  it('answers once the tasks are with the host', async () => {
    const store = storeOf('me');
    const { log, install } = await run(store);

    expect(install).toHaveBeenCalledWith(store, 'me', 'Getting started', [
      { workspace: false, ai: true },
    ]);
    expect(log).toEqual([
      'install',
      'flush',
      { method: 'onboardingInstalled', ok: true },
    ]);
  });

  it('answers a failure with its message', async () => {
    const { log } = await run(
      storeOf('me'),
      vi.fn<Install>(async () => {
        throw new Error('no drive');
      }),
    );

    expect(log.at(-1)).toEqual({
      method: 'onboardingInstalled',
      ok: false,
      error: 'no drive',
    });
    expect((await run(storeOf())).log).toEqual([
      expect.objectContaining({ ok: false }),
    ]);
  });
});

describe('in the embed', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers tasks about AI, and the desktop app on any device', async () => {
    expect(showAppAI(false, true)).toBe(true);
    expect(showAppAI(false, false)).toBe(false);

    const { enableEmbedMode } = await import('../helpers/embedMode');
    const { installTarget } = await import('../helpers/tasks/installation');
    enableEmbedMode();

    for (const userAgent of ['Android', 'Macintosh']) {
      vi.stubGlobal('navigator', { userAgent, maxTouchPoints: 0 });
      expect(installTarget()).toBe('desktop');
    }
  });
});
