// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { store } from './viewClient.js';

it('waits for host-owned catalog preparation after ordinary context requests expire', async () => {
  vi.useFakeTimers();
  const post = vi
    .spyOn(window.parent, 'postMessage')
    .mockImplementation(() => {});

  try {
    const ordinaryContext = store.getContext();
    const ordinaryTimeout = expect(ordinaryContext).rejects.toThrow(
      'The host did not answer context in time.',
    );
    const preparation = store
      .getContext({ prepare: true })
      .catch(error => error);
    const [request] = post.mock.lastCall;

    await vi.advanceTimersByTimeAsync(60_000);
    await ordinaryTimeout;

    const prepared = { collectionsNeedPreparation: false };
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window.parent,
        data: {
          type: 'atomic.view.response',
          version: 1,
          id: request.id,
          result: prepared,
        },
      }),
    );

    expect(await preparation).toEqual(prepared);
  } finally {
    post.mockRestore();
    vi.useRealTimers();
  }
});
