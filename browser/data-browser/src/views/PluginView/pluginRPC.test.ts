import { expect, it, vi } from 'vitest';
import { core, server } from '@tomic/react';
import { INSTALLED } from '@helpers/extensions/installed';
import { LegacyViewAdapter } from './legacyViewAdapter';

function fixture() {
  let receive: (event: MessageEvent) => void = () => {};
  vi.stubGlobal('window', {
    addEventListener: (_: string, listener: unknown) => {
      receive = listener as typeof receive;
    },
    removeEventListener: vi.fn(),
  });
  const target = { postMessage: vi.fn() };
  const frame = {
    contentWindow: target,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  let callback: (resource: unknown) => void = () => {};
  let granted = true;
  const stop = vi.fn();
  const page = 'did:ad:page';
  const record = (subject: string) => ({
    subject,
    title: subject,
    get: () => undefined,
    getEntries: () => [[core.properties.name, subject]],
    getPropVals: (): Record<string, unknown> => ({}),
    getCreatedBy: () => undefined,
    hasClasses: (klass: string) =>
      subject === 'plugin' && klass === server.classes.plugin,
    set: vi.fn(),
    save: vi.fn(),
  });
  const rows = new Map(
    [page, 'outside', 'plugin', 'app'].map(id => [id, record(id)]),
  );
  const store = {
    getResource: vi.fn(async (id: string) => rows.get(id)),
    getResourceAncestry: async () => [],
    subscribe: vi.fn((_: string, listener: typeof callback) => {
      callback = listener;

      return stop;
    }),
  };
  const permission = vi.fn(async () => false);
  const navigate = vi.fn();
  const adapter = new LegacyViewAdapter({
    context: {
      resource: { subject: page, title: page, loading: false, props: {} },
      agent: 'user',
    },
    store: store as never,
    iFrame: frame as never,
    pluginResource: { subject: 'app', get: () => 'plugin-agent' } as never,
    navigate,
    pickFile: async () => undefined,
    pickResource: async () => undefined,
    requestReadPermission: async () => granted,
    hasReadPermission: () => granted,
    requestWritePermission: permission,
  });
  const send = (type: string, args: unknown, source: unknown = target) =>
    receive({
      source,
      data: { type, requestId: 'request', args },
    } as MessageEvent);

  return {
    adapter,
    wire: (data: unknown) =>
      receive({ source: target, data } as unknown as MessageEvent),
    send,
    target,
    store,
    rows,
    permission,
    navigate,
    stop,
    notify: () => callback(rows.get('outside')),
    revoke: () => {
      granted = false;
    },
  };
}

it('retains permitted edits, refuses outside writes and refuses editing plugin code', async () => {
  const f = fixture();
  f.send('commit', {
    commit: {
      subject: 'did:ad:page',
      set: { [core.properties.name]: 'Updated' },
    },
  });
  await vi.waitFor(() =>
    expect(f.rows.get('did:ad:page')!.save).toHaveBeenCalledTimes(1),
  );
  f.send('commit', {
    commit: { subject: 'outside', set: { [core.properties.name]: 'No' } },
  });
  await vi.waitFor(() => expect(f.permission).toHaveBeenCalled());
  expect(f.rows.get('outside')!.save).not.toHaveBeenCalled();
  f.send('commit', { commit: { subject: 'plugin', destroy: true } });
  await vi.waitFor(() =>
    expect(f.target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'unauthorized',
        message: 'App cannot edit app resources',
      }),
      '*',
    ),
  );
  f.adapter.stopServer();
});

it("leaves an app's own rights and origin to the person", async () => {
  const f = fixture();
  f.permission.mockResolvedValue(true);

  for (const commit of [
    { set: { [core.properties.write]: ['someone'] } },
    { set: { [server.properties.grants]: 'more' } },
    { remove: [core.properties.read] },
    { destroy: true },
  ]) {
    f.target.postMessage.mockClear();
    f.send('commit', { commit: { subject: 'app', ...commit } });
    await vi.waitFor(() =>
      expect(f.target.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'App cannot edit app resources' }),
        '*',
      ),
    );
  }

  expect(f.rows.get('app')!.save).not.toHaveBeenCalled();
  f.send('commit', {
    commit: { subject: 'app', set: { [core.properties.name]: 'Mine' } },
  });
  await vi.waitFor(() => expect(f.rows.get('app')!.save).toHaveBeenCalled());
  f.adapter.stopServer();
});

it.each([
  ...INSTALLED,
  core.properties.isA,
  core.properties.read,
  core.properties.write,
  'https://atomicdata.dev/properties/append',
  core.properties.parent,
  'did:ad:p-catalog',
])("leaves an app's own %s to the person", async property => {
  const f = fixture();
  f.permission.mockResolvedValue(true);
  const app = f.rows.get('app')!;
  const stored: Record<string, unknown> = { [property]: ['stored'] };
  app.get = ((p: string) => stored[p]) as never;
  app.getPropVals = () => stored;
  f.rows.set('did:ad:p-catalog', {
    ...f.rows.get('outside')!,
    get: ((p: string) =>
      p === core.properties.shortname ? 'app-catalog-id' : undefined) as never,
  });
  let id = 0;

  const ask = async (op: string, args: unknown) => {
    f.wire({ type: 'atomic.view.request', version: 1, id: ++id, op, args });

    return await vi.waitFor(() => {
      const reply = f.target.postMessage.mock.calls
        .map(([each]) => each)
        .find(each => each.id === id);
      expect(reply).toBeDefined();

      return reply as { error?: string };
    });
  };

  for (const [op, args] of [
    ['save', { subject: 'app', propVals: { [property]: ['other'] } }],
    ['save', { subject: 'app', remove: [property] }],
    ['patch', { commit: { subject: 'app', set: { [property]: ['other'] } } }],
    ['patch', { commit: { subject: 'app', remove: [property] } }],
  ] as const)
    expect((await ask(op, args)).error, op).toBeTruthy();
  expect(app.save).not.toHaveBeenCalled();

  // Sent back as it was, it changes nothing.
  const same = { subject: 'app', propVals: { [property]: ['stored'] } };
  expect((await ask('save', same)).error).toBeUndefined();
  expect(app.save).toHaveBeenCalledTimes(1);
  if (property !== 'did:ad:p-catalog') expect(app.set).not.toHaveBeenCalled();
  f.adapter.stopServer();
});

it('leaves what holds the app to the person, and installs none', async () => {
  const f = fixture();
  f.permission.mockResolvedValue(true);
  f.rows.get('app')!.get = ((p: string) =>
    p === core.properties.parent ? 'outside' : undefined) as never;
  const isA = [server.classes.installation];

  for (const [id, op, args] of [
    [1, 'destroy', { subject: 'outside' }],
    [
      2,
      'save',
      { subject: 'outside', propVals: { [core.properties.parent]: 'x' } },
    ],
    [
      3,
      'save',
      { subject: 'outside', propVals: { [core.properties.isA]: isA } },
    ],
    [4, 'create', { parent: 'outside', isA }],
    [
      5,
      'save',
      { subject: 'outside', propVals: { [core.properties.write]: ['x'] } },
    ],
    [6, 'save', { subject: 'outside', remove: [core.properties.read] }],
  ] as const) {
    f.wire({ type: 'atomic.view.request', version: 1, id, op, args });
    await vi.waitFor(() =>
      expect(f.target.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id,
          error: expect.stringContaining('app resources'),
        }),
        '*',
      ),
    );
  }

  f.adapter.stopServer();
});

it('stops notifications after a grant is revoked and routes navigation through the host', async () => {
  const f = fixture();
  f.send('subscribe', { subject: 'outside' });
  await vi.waitFor(() => expect(f.store.subscribe).toHaveBeenCalledTimes(1));
  f.notify();
  await vi.waitFor(() =>
    expect(f.target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'resource-notification' }),
      '*',
    ),
  );
  f.target.postMessage.mockClear();
  f.revoke();
  f.notify();
  await vi.waitFor(() => expect(f.stop).toHaveBeenCalledTimes(1));
  expect(f.target.postMessage).not.toHaveBeenCalled();
  f.send('navigate', { subject: 'did:ad:page' });
  await vi.waitFor(() => expect(f.navigate).toHaveBeenCalled());
  f.adapter.stopServer();
});

it('does not resume a write when its permission dialog outlives the view', async () => {
  const f = fixture();
  let allow!: (granted: boolean) => void;
  f.permission.mockImplementation(
    () =>
      new Promise(resolve => {
        allow = resolve;
      }),
  );
  f.send('commit', {
    commit: { subject: 'outside', set: { [core.properties.name]: 'Late' } },
  });
  await vi.waitFor(() => expect(f.permission).toHaveBeenCalled());
  f.adapter.stopServer();
  allow(true);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(f.rows.get('outside')!.save).not.toHaveBeenCalled();
  expect(f.target.postMessage).not.toHaveBeenCalled();
});

it('accepts v1 requests without trusting caller-supplied policy and acknowledges watches', async () => {
  const f = fixture();
  const wire = (id: number, op: string, args: unknown) =>
    f.wire({ type: 'atomic.view.request', version: 1, id, op, args });
  wire(1, 'get', { subject: 'did:ad:page' });
  await vi.waitFor(() =>
    expect(f.target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'atomic.view.response',
        version: 1,
        id: 1,
        result: expect.objectContaining({
          subject: 'did:ad:page',
          props: expect.any(Object),
        }),
      }),
      '*',
    ),
  );
  wire(2, 'patch', {
    policy: { kind: 'app', root: 'outside' },
    commit: { subject: 'outside', set: { [core.properties.name]: 'No' } },
  });
  await vi.waitFor(() => expect(f.permission).toHaveBeenCalled());
  expect(f.rows.get('outside')!.save).not.toHaveBeenCalled();
  wire(3, 'subscribe', { subject: 'did:ad:page' });
  await vi.waitFor(() =>
    expect(f.target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 3, result: true }),
      '*',
    ),
  );
  wire(4, 'unsubscribe', { subject: 'did:ad:page' });
  await vi.waitFor(() => expect(f.stop).toHaveBeenCalled());
  wire(5, 'create', {});
  await vi.waitFor(() =>
    expect(f.target.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 5, error: expect.any(String) }),
      '*',
    ),
  );
  f.adapter.stopServer();
});

it('refuses a create whose property values set class, place or rights', async () => {
  const f = fixture();
  const newResource = vi.fn(async () => f.rows.get('outside'));
  Object.assign(f.store, { newResource });
  const reserved = [
    core.properties.isA,
    core.properties.parent,
    core.properties.read,
    core.properties.write,
    'https://atomicdata.dev/properties/append',
    'https://atomicdata.dev/properties/drive',
  ];

  for (const [index, key] of reserved.entries()) {
    const value =
      key === core.properties.isA ? [server.classes.plugin] : 'outside';
    f.wire({
      type: 'atomic.view.request',
      version: 1,
      id: index + 1,
      op: 'create',
      args: { isA: [], propVals: { [key]: value } },
    });
    await vi.waitFor(() =>
      expect(f.target.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: index + 1,
          error: `App cannot set ${key} when creating a resource`,
        }),
        '*',
      ),
    );
  }

  expect(newResource).not.toHaveBeenCalled();

  f.wire({
    type: 'atomic.view.request',
    version: 1,
    id: 99,
    op: 'create',
    args: { isA: [], propVals: { [core.properties.name]: 'Fine' } },
  });
  await vi.waitFor(() => expect(newResource).toHaveBeenCalledTimes(1));
  f.adapter.stopServer();
});
