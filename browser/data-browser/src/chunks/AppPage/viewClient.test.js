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
  it('waits for a person as long as the host asks one something', async () => {
    vi.useFakeTimers();
    const win = fakeWindow();
    const sent = [];
    win.parent = { postMessage: message => sent.push(message) };
    vi.stubGlobal('window', win);
    vi.stubGlobal('__atomicCollectionPort', undefined);
    vi.stubGlobal('__atomicHostPort', undefined);

    try {
      const { store } = await import('./viewClient.js');
      const settled = vi.fn();
      const asked = store.getResource('did:ad:asked');
      asked.then(settled, settled);
      const forgotten = store
        .getResource('did:ad:forgotten')
        .catch(e => e.message);
      const { id } = sent.find(m => m.args?.subject === 'did:ad:asked');
      const [receive] = messageListeners(win);
      const from = data => receive({ source: win.parent, data });

      from({ type: 'atomic.view.waiting', version: 1, id });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(await forgotten).toEqual(expect.any(String));
      expect(settled).not.toHaveBeenCalled();
      from({
        type: 'atomic.view.response',
        version: 1,
        id,
        result: { subject: 'did:ad:asked', props: {}, title: 'Asked' },
      });
      expect(await asked).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['window', 'port'])(
    'says at once what cannot be sent over the %s',
    async over => {
      const win = fakeWindow();
      const postMessage = message => void structuredClone(message);
      win.parent = { postMessage };
      vi.stubGlobal('window', win);
      vi.stubGlobal('__atomicCollectionPort', undefined);
      vi.stubGlobal(
        '__atomicHostPort',
        over === 'port'
          ? Promise.resolve({ postMessage, addEventListener() {}, start() {} })
          : undefined,
      );
      const { store } = await import('./viewClient.js');
      const row = { subject: 'did:ad:row', save() {} };

      await expect(store.search(row)).rejects.toThrow(
        'store.search: `text` is a whole resource: give its `.subject`.',
      );
      await expect(
        store.ui.setPreference('sort', { by: () => 1 }),
      ).rejects.toThrow(
        'store.ui.setPreference: `value.by` is a function, which cannot be sent.',
      );
    },
  );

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

  it('tells the host whether somebody is typing, so it can start over', async () => {
    const win = fakeWindow();
    const sent = [];
    win.parent.postMessage = message => sent.push(message);
    vi.stubGlobal('window', win);
    vi.stubGlobal('__atomicCollectionPort', undefined);
    vi.stubGlobal('__atomicHostPort', undefined);
    await import('./viewClient.js');

    const typeIn = field =>
      win.listeners
        .find(each => each.type === 'input')
        .listener({ composedPath: () => [field] });

    const typing = () => {
      for (const listener of messageListeners(win))
        listener({
          source: win.parent,
          data: { type: 'atomic.view.typing', version: 1 },
        });

      return sent.pop().typing;
    };

    const field = (value, matches = true) => ({
      value,
      isConnected: true,
      matches: () => matches,
    });
    expect(typing()).toBe(false);

    const name = field('Oma');
    const amount = field('12');
    typeIn(name);
    typeIn(amount);
    expect(typing()).toBe(true);
    // One that is saved is emptied, or drawn again.
    amount.value = '';
    expect(typing()).toBe(true);
    name.isConnected = false;
    expect(typing()).toBe(false);

    typeIn(field('on', false));
    expect(typing()).toBe(false);
    typeIn({ isConnected: true, isContentEditable: true, textContent: 'x' });
    expect(typing()).toBe(true);
  });

  it('tells the host now and then that somebody is using it', async () => {
    vi.useFakeTimers();
    const win = fakeWindow();
    const sent = [];
    win.parent.postMessage = message => sent.push(message);
    vi.stubGlobal('window', win);
    vi.stubGlobal('__atomicCollectionPort', undefined);
    vi.stubGlobal('__atomicHostPort', undefined);

    try {
      await import('./viewClient.js');

      const move = () => {
        for (const { type, listener } of win.listeners)
          if (type === 'pointermove') listener({});
      };

      move();
      move();
      expect(sent).toEqual([{ type: 'atomic.view.active', version: 1 }]);
      vi.advanceTimersByTime(30_000);
      move();
      expect(sent).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the host resource menu on a right-click on a row', async () => {
    const win = fakeWindow();
    const sent = [];
    const port = {
      addEventListener() {},
      start() {},
      postMessage(message) {
        sent.push(message);
      },
    };
    vi.stubGlobal('window', win);
    vi.stubGlobal('__atomicCollectionPort', port);
    vi.stubGlobal('__atomicHostPort', undefined);

    await import('./viewClient.js');
    const onContextMenu = win.listeners.find(
      l => l.type === 'contextmenu',
    ).listener;
    const card = { dataset: { kanbanCardSubject: 'urn:row' } };
    const event = (target, defaultPrevented = false) => ({
      target,
      clientX: 12,
      clientY: 34,
      defaultPrevented,
      preventDefault: vi.fn(),
    });
    const inCard = {
      closest: selector => (selector.includes('kanban') ? card : null),
    };
    const inTextField = { closest: selector => (selector ? card : null) };

    const right = event(inCard);
    onContextMenu(right);
    expect(right.preventDefault).toHaveBeenCalled();
    expect(sent).toEqual([
      expect.objectContaining({
        op: 'collection',
        args: { action: 'menu', subject: 'urn:row', x: 12, y: 34 },
      }),
    ]);

    // A text field keeps the browser's menu; a handled event stays handled.
    onContextMenu(event(inTextField));
    onContextMenu(event(inCard, true));
    expect(sent).toHaveLength(1);
  });
});
