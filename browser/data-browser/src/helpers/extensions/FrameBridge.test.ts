import { expect, it, vi } from 'vitest';
import { FrameBridge, type FrameSession } from './FrameBridge';

function fixture() {
  let message: (event: MessageEvent) => void = () => {};
  let reload: () => void = () => {};
  const target = { postMessage: vi.fn() };
  const host = {
    addEventListener: (_: string, listener: unknown) => {
      message = listener as typeof message;
    },
    removeEventListener: vi.fn(),
  };
  const frame = {
    contentWindow: target,
    src: '',
    getAttribute(name: string) {
      return name === 'src' ? this.src : null;
    },
    addEventListener: (_: string, listener: unknown) => {
      reload = listener as typeof reload;
    },
    removeEventListener: vi.fn(),
  };
  const received: FrameSession[] = [];
  const bridge = new FrameBridge(
    frame as never,
    (_, session) => {
      received.push(session);
    },
    'dark',
    host as never,
  );
  const send = (data: unknown, source: unknown = target) =>
    message({ data, source } as MessageEvent);

  return {
    bridge,
    send,
    received,
    target,
    reload: () => reload(),
    host,
    frame,
  };
}

it('accepts both adapter envelopes only from its own frame, including ready messages', () => {
  const f = fixture();
  f.send({ type: '__atomic_plugin_ready' }, {});
  f.send({ __atomic: true, id: 1, op: 'get' }, {});
  f.send(null);
  expect(f.target.postMessage).not.toHaveBeenCalled();
  expect(f.received).toHaveLength(0);
  f.send({ type: '__atomic_plugin_ready' });
  expect(f.target.postMessage).toHaveBeenLastCalledWith(
    { type: '__atomic_style', css: 'dark' },
    '*',
  );
  f.send({ __atomic: true, id: 1, op: 'get' });
  f.send({ type: 'get-resource', requestId: 'legacy' });
  expect(f.received).toHaveLength(2);
  f.bridge.setStyle('light');
  expect(f.target.postMessage).toHaveBeenLastCalledWith(
    { type: '__atomic_style', css: 'light' },
    '*',
  );
});

it('deduplicates subscriptions and releases them on unsubscribe, reload and close', () => {
  const f = fixture();
  f.send({ id: 1 });
  const stop = vi.fn();
  const subscribe = vi.fn(() => stop);
  f.received[0].watch('row', subscribe);
  f.received[0].watch('row', subscribe);
  expect(subscribe).toHaveBeenCalledTimes(1);
  // Initial document load may follow its ready message and first requests.
  f.reload();
  expect(stop).not.toHaveBeenCalled();
  f.received[0].unwatch('row');
  expect(stop).toHaveBeenCalledTimes(1);
  f.received[0].watch('row', subscribe);
  f.send({ type: '__atomic_plugin_ready' });
  expect(stop).toHaveBeenCalledTimes(2);
  f.received[0].watch('late', subscribe);
  f.received[0].post('late response');
  expect(subscribe).toHaveBeenCalledTimes(2);
  expect(f.target.postMessage).not.toHaveBeenCalledWith('late response', '*');
  f.send({ id: 2 });
  f.received[1].watch('row', subscribe);
  f.bridge.close();
  f.bridge.close();
  f.received[1].post('after unmount');
  expect(stop).toHaveBeenCalledTimes(3);
  expect(f.target.postMessage).not.toHaveBeenCalledWith('after unmount', '*');
  expect(f.host.removeEventListener).toHaveBeenCalledTimes(1);
});

it('tells the frame whether the host is light or dark, and keeps saying so on reload', () => {
  const f = fixture();
  f.bridge.setStyle('css-dark', 'dark');
  expect(f.target.postMessage).toHaveBeenLastCalledWith(
    { type: '__atomic_style', css: 'css-dark', colorScheme: 'dark' },
    '*',
  );
  // A reloaded frame gets the same theme it had.
  f.send({ type: '__atomic_plugin_ready' });
  expect(f.target.postMessage).toHaveBeenLastCalledWith(
    { type: '__atomic_style', css: 'css-dark', colorScheme: 'dark' },
    '*',
  );
  f.reload();
  expect(f.target.postMessage).toHaveBeenLastCalledWith(
    { type: '__atomic_style', css: 'css-dark', colorScheme: 'dark' },
    '*',
  );
  f.bridge.setStyle('css-light', 'light');
  expect(f.target.postMessage).toHaveBeenLastCalledWith(
    { type: '__atomic_style', css: 'css-light', colorScheme: 'light' },
    '*',
  );
});

it('ends the session for good when the frame loads a second document', () => {
  const f = fixture();
  f.send({ type: '__atomic_plugin_ready' });
  f.send({ id: 1 });
  const stop = vi.fn();
  f.received[0].watch('row', () => stop);
  f.reload();
  expect(f.received[0].isActive()).toBe(true);
  f.target.postMessage.mockClear();

  // Same window, another document: nothing is heard and nothing is said.
  f.reload();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(f.received[0].isActive()).toBe(false);
  f.send({ id: 2 });
  f.send({ type: '__atomic_plugin_ready' });
  f.bridge.setStyle('light', 'light');
  f.received[0].post('late');
  expect(f.received).toHaveLength(1);
  expect(f.target.postMessage).not.toHaveBeenCalled();
});

it('ends the session when a second document announces itself', () => {
  const f = fixture();
  f.send({ type: '__atomic_plugin_ready' });
  f.target.postMessage.mockClear();
  f.send({ type: '__atomic_plugin_ready' });
  f.send({ id: 1 });
  expect(f.received).toHaveLength(0);
  expect(f.target.postMessage).not.toHaveBeenCalled();
});

it('stays ended for the next bridge on the same document, and starts over when the host navigates', () => {
  const f = fixture();
  f.reload();
  f.reload();
  f.bridge.close();
  const received: unknown[] = [];
  const again = new FrameBridge(
    f.frame as never,
    data => received.push(data),
    '',
    f.host as never,
  );
  f.send({ id: 1 });
  expect(received).toHaveLength(0);

  // Only the host can change `src`, so this is a document it chose.
  f.frame.src = 'https://example.com/next';
  f.send({ type: '__atomic_plugin_ready' });
  f.reload();
  f.send({ id: 2 });
  expect(received).toEqual([{ id: 2 }]);
  again.close();
});

it('hands a document that asks for it a private port, and then hears only that port', async () => {
  const f = fixture();
  f.send({ type: '__atomic_plugin_ready', port: true });
  const handover = f.target.postMessage.mock.calls.find(
    ([message]) => message.type === '__atomic_port',
  )!;
  const port: MessagePort = handover[2][0];
  const answers: unknown[] = [];
  port.onmessage = event => answers.push(event.data);

  // The window is no longer a way in, whoever holds it.
  f.send({ id: 'window' });
  expect(f.received).toHaveLength(0);

  port.postMessage({ id: 'port' });
  await vi.waitFor(() => expect(f.received).toHaveLength(1));
  f.target.postMessage.mockClear();
  f.received[0].post({ id: 'port', result: 1 });
  await vi.waitFor(() => expect(answers).toEqual([{ id: 'port', result: 1 }]));
  expect(f.target.postMessage).not.toHaveBeenCalled();

  // A bridge that replaces this one keeps the document's port.
  f.bridge.close();
  const received: unknown[] = [];
  const next = new FrameBridge(
    f.frame as never,
    data => received.push(data),
    '',
    f.host as never,
  );
  port.postMessage({ id: 'again' });
  await vi.waitFor(() => expect(received).toEqual([{ id: 'again' }]));

  // Whoever announces itself again gets no second port, and ends the first.
  f.send({ type: '__atomic_plugin_ready', port: true });
  expect(f.target.postMessage).not.toHaveBeenCalled();
  port.postMessage({ id: 'gone' });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(received).toHaveLength(1);
  next.close();
});

it('hears nothing on the window when the host wrote a shell that uses a port', () => {
  const f = fixture();
  f.bridge.close();
  const received: unknown[] = [];
  const bridge = new FrameBridge(
    f.frame as never,
    data => received.push(data),
    '',
    f.host as never,
    undefined,
    true,
  );
  f.send({ id: 1 });
  f.send({ type: '__atomic_plugin_ready' });
  f.send({ id: 2 });
  expect(received).toHaveLength(0);
  bridge.close();
});
