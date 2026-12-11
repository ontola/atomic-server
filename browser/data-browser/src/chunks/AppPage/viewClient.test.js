// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, describe, expect, it, vi } from 'vitest';

/** A `window` that records its listeners, as far as the module needs one. */
function fakeWindow() {
  const listeners = [];

  return {
    listeners,
    parent: {},
    addEventListener(type, listener) {
      listeners.push({ type, listener });
    },
    removeEventListener(type, listener) {
      const at = listeners.findIndex(
        l => l.type === type && l.listener === listener,
      );
      if (at !== -1) listeners.splice(at, 1);
    },
  };
}

const messageListeners = win =>
  win.listeners.filter(l => l.type === 'message').map(l => l.listener);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('viewClient host transport', () => {
  it('stops reading host messages from the window once the port is in use', async () => {
    const win = fakeWindow();
    const port = {
      listeners: [],
      started: false,
      addEventListener(type, listener) {
        this.listeners.push({ type, listener });
      },
      start() {
        this.started = true;
      },
      postMessage() {},
    };
    let handOver;
    vi.stubGlobal('window', win);
    vi.stubGlobal('__atomicCollectionPort', undefined);
    vi.stubGlobal(
      '__atomicHostPort',
      new Promise(resolve => {
        handOver = resolve;
      }),
    );

    await import('./viewClient.js');
    // Until the port arrives the window carries the host's messages.
    const before = messageListeners(win);
    expect(before).toHaveLength(2);

    handOver(port);
    await Promise.resolve();
    await Promise.resolve();

    expect(port.started).toBe(true);
    expect(port.listeners.map(l => l.type)).toEqual(['message']);
    // Only the theme listener is left on the window.
    const after = messageListeners(win);
    expect(after).toHaveLength(1);
    expect(after[0]).toBe(before[1]);
  });

  it('keeps the window as the transport when no port is offered', async () => {
    const win = fakeWindow();
    vi.stubGlobal('window', win);
    vi.stubGlobal('__atomicCollectionPort', undefined);
    vi.stubGlobal('__atomicHostPort', undefined);

    await import('./viewClient.js');
    await Promise.resolve();

    expect(messageListeners(win)).toHaveLength(2);
  });
});

it('waits for host-owned catalog preparation after ordinary context requests expire', async () => {
  vi.useFakeTimers();
  const { store } = await import('./viewClient.js');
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
