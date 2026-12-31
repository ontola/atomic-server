import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { ViewStore } from './store';
import { isViewRequest } from './viewProtocol';

afterEach(() => {
  vi.unstubAllGlobals();
});

function frame() {
  const listeners: Array<(event: MessageEvent) => void> = [];
  const parent = { postMessage: vi.fn() };
  const window = {
    parent,
    addEventListener: (type: string, listener: (typeof listeners)[number]) =>
      type === 'message' && listeners.push(listener),
    removeEventListener: vi.fn(),
  };
  const reply = (data: unknown) =>
    listeners.forEach(listener =>
      listener({ source: parent, data } as unknown as MessageEvent),
    );

  return { window, reply, parent };
}

function driveAppStore(f: ReturnType<typeof frame>) {
  const source = readFileSync(
    new URL(
      '../../data-browser/src/chunks/AppPage/viewClient.js',
      import.meta.url,
    ),
    'utf8',
  );

  return new Function(
    'window',
    'setTimeout',
    'clearTimeout',
    source.replace('export const store', 'const store') + '\nreturn store;',
  )(
    f.window,
    () => 0,
    () => undefined,
  );
}

/** What a view asked of the host. A drive app's client also asks for the
 *  person's language before its first resource; that is left out. */
const requests = (f: ReturnType<typeof frame>) =>
  f.parent.postMessage.mock.calls
    .map(([message]) => message)
    .filter(message => message.op !== 'environment');

const methods = (object: object) =>
  [
    ...Object.keys(object),
    ...Object.getOwnPropertyNames(Object.getPrototypeOf(object)),
  ]
    .filter(
      name =>
        name !== 'constructor' &&
        typeof (object as Record<string, unknown>)[name] === 'function',
    )
    .sort();

const shared = [
  'apply',
  'callExport',
  'undo',
  'getContext',
  'getResource',
  'newResource',
  'query',
  'search',
  'subscribe',
];

it('gives a drive app and a packaged view one store API', () => {
  const f = frame();
  vi.stubGlobal('window', f.window);
  const packaged = new ViewStore();
  const app = driveAppStore(f);

  for (const name of shared) {
    expect(typeof app[name], name).toBe('function');
    expect(typeof (packaged as never)[name], name).toBe('function');
  }

  // `list` draws a ready-made list inside the app itself, for apps written as
  // one file of plain JavaScript. A packaged view brings its own components.
  expect(methods(app.ui).filter(name => name !== 'list')).toEqual(
    methods(packaged.ui),
  );
  expect(methods(app.files)).toEqual(methods(packaged.files));
});

it.each(['packaged', 'drive app'])(
  'reads and writes a document body as Markdown, and imports a file by URL: %s',
  async kind => {
    const f = frame();
    vi.stubGlobal('window', f.window);
    const store = kind === 'packaged' ? new ViewStore() : driveAppStore(f);

    const answer = (result: unknown) => {
      const request = f.parent.postMessage.mock.calls.at(-1)![0];
      expect(isViewRequest(request)).toBe(true);
      f.reply({
        type: 'atomic.view.response',
        version: 1,
        id: request.id,
        result,
      });

      return request;
    };

    const reading = store.documents.getMarkdown('did:ad:page');
    expect(answer('# Title')).toMatchObject({
      op: 'getMarkdown',
      args: { subject: 'did:ad:page' },
    });
    expect(await reading).toBe('# Title');

    const writing = store.documents.setMarkdown('did:ad:page', '# New');
    expect(answer({ subject: 'did:ad:page' })).toMatchObject({
      op: 'setMarkdown',
      args: { subject: 'did:ad:page', markdown: '# New' },
    });
    expect(await writing).toBeUndefined();

    const read = store.documents.read('did:ad:page');
    expect(answer({ markdown: '# New', version: 'v1' })).toMatchObject({
      op: 'readMarkdown',
      args: { subject: 'did:ad:page' },
    });
    expect(await read).toEqual({ markdown: '# New', version: 'v1' });

    const guarded = store.documents.setMarkdown('did:ad:page', '# Newer', {
      ifVersion: 'v1',
    });
    expect(answer({ subject: 'did:ad:page' })).toMatchObject({
      op: 'setMarkdown',
      args: { subject: 'did:ad:page', markdown: '# Newer', ifVersion: 'v1' },
    });
    await guarded;

    const importing = store.files.importFromUrl({
      url: 'https://files.example/a.png',
      parent: 'did:ad:page',
      filename: 'a.png',
      mimeType: 'image/png',
    });
    expect(answer({ subject: 'did:ad:file' })).toMatchObject({
      op: 'importFile',
      args: {
        url: 'https://files.example/a.png',
        parent: 'did:ad:page',
        filename: 'a.png',
        mimeType: 'image/png',
      },
    });
    expect(await importing).toEqual({ subject: 'did:ad:file' });
  },
);

it.each(['packaged', 'drive app'])(
  'carries File and Blob values over the shared file protocol: %s',
  async kind => {
    const f = frame();
    vi.stubGlobal('window', f.window);
    vi.stubGlobal('fetch', vi.fn());
    const store = kind === 'packaged' ? new ViewStore() : driveAppStore(f);
    const file = new File(['original bytes'], 'original.txt', {
      type: 'text/plain',
    });
    const uploaded = store.files.upload(file);
    const upload = f.parent.postMessage.mock.calls.at(-1)![0];
    expect(isViewRequest(upload)).toBe(true);
    expect(upload).toMatchObject({ op: 'uploadFile', args: { file } });
    f.reply({
      type: 'atomic.view.response',
      version: 1,
      id: upload.id,
      result: 'did:ad:file',
    });
    expect(await uploaded).toBe('did:ad:file');

    const reading = store.files.read('did:ad:file');
    const read = f.parent.postMessage.mock.calls.at(-1)![0];
    expect(isViewRequest(read)).toBe(true);
    expect(read).toMatchObject({
      op: 'readFile',
      args: { subject: 'did:ad:file' },
    });
    f.reply({
      type: 'atomic.view.response',
      version: 1,
      id: read.id,
      result: file,
    });
    expect(await (await reading)?.text()).toBe('original bytes');
    expect(fetch).not.toHaveBeenCalled();

    const missing = store.files.read('did:ad:missing');
    const ask = f.parent.postMessage.mock.calls.at(-1)![0];
    f.reply({
      type: 'atomic.view.response',
      version: 1,
      id: ask.id,
      result: undefined,
    });
    expect(await missing).toBeUndefined();
  },
);

it.each(['packaged', 'drive app'])(
  'shapes a resource like @tomic/lib does: %s',
  async kind => {
    const f = frame();
    vi.stubGlobal('window', f.window);
    const store = kind === 'packaged' ? new ViewStore() : driveAppStore(f);

    const pending = store.getResource('https://x.dev/row');
    const [request] = requests(f);
    expect(isViewRequest(request)).toBe(true);
    f.reply({
      type: 'atomic.view.response',
      version: 1,
      id: request.id,
      result: {
        subject: 'https://x.dev/row',
        title: 'Row',
        props: { 'https://atomicdata.dev/properties/isA': ['https://x.dev/C'] },
      },
    });

    // A drive app's client looks up the class too, for the names of columns.
    // Without an answer the resource is there all the same.
    if (kind === 'drive app') {
      const lookup = await vi.waitFor(() => {
        const [, next] = requests(f);
        expect(next).toBeDefined();

        return next;
      });
      f.reply({
        type: 'atomic.view.response',
        version: 1,
        id: lookup.id,
        error: 'Not allowed',
      });
    }

    const resource = await pending;

    expect(resource.title).toBe('Row');
    expect(resource.getClasses()).toEqual(['https://x.dev/C']);
    expect(resource.hasClasses('https://x.dev/C')).toBe(true);

    // Stages, then sends only what changed, removals apart.
    resource.set('https://x.dev/a', 1).remove('https://x.dev/b');
    void resource.save();
    const save = requests(f).at(-1);
    expect(save).toMatchObject({
      op: 'save',
      args: {
        subject: 'https://x.dev/row',
        propVals: { 'https://x.dev/a': 1 },
        remove: ['https://x.dev/b'],
      },
    });
  },
);

it('sends a query with its sort, filters and page as they are', () => {
  const f = frame();
  vi.stubGlobal('window', f.window);
  const query = {
    property: 'https://atomicdata.dev/properties/parent',
    value: 'https://x.dev/table',
    filters: [{ property: 'https://x.dev/done', value: 'false' }],
    sortBy: 'https://x.dev/due',
    sortDesc: true,
    pageSize: 25,
    page: 2,
  };

  for (const store of [new ViewStore(), driveAppStore(f)]) {
    void store.query(query);
    expect(f.parent.postMessage.mock.calls.at(-1)![0]).toMatchObject({
      op: 'query',
      args: query,
    });
  }
});

it('reduces a picked resource to its subject, whichever host answered', async () => {
  const f = frame();
  vi.stubGlobal('window', f.window);
  const store = new ViewStore();

  for (const answer of ['https://x.dev/a', { subject: 'https://x.dev/a' }]) {
    const pending = store.ui.pickResource();
    const request = f.parent.postMessage.mock.calls.at(-1)![0];
    f.reply({
      type: 'atomic.view.response',
      version: 1,
      id: request.id,
      result: answer,
    });
    expect(await pending).toBe('https://x.dev/a');
  }
});

it('hands a subscriber the fresh resource when its subject changes', async () => {
  const f = frame();
  vi.stubGlobal('window', f.window);
  const store = new ViewStore();
  const seen: string[] = [];
  store.subscribe('https://x.dev/row', r => seen.push(r.title));

  f.reply({
    type: 'atomic.view.change',
    version: 1,
    subject: 'https://x.dev/row',
    resource: { subject: 'https://x.dev/row', title: 'Renamed', props: {} },
  });
  await Promise.resolve();
  await Promise.resolve();

  expect(seen).toEqual(['Renamed']);
});

it('still notifies a drive app when the changed resource cannot be read', async () => {
  const f = frame();
  vi.stubGlobal('window', f.window);
  const store = driveAppStore(f);
  const calls: unknown[] = [];
  store.subscribe('https://x.dev/row', (resource: unknown) =>
    calls.push(resource),
  );
  f.reply({
    type: 'atomic.view.change',
    version: 1,
    subject: 'https://x.dev/row',
  });
  const get = f.parent.postMessage.mock.calls.at(-1)![0];
  expect(get.op).toBe('get');
  f.reply({
    type: 'atomic.view.response',
    version: 1,
    id: get.id,
    error: 'gone',
  });
  await new Promise(r => setTimeout(r, 0));

  expect(calls).toEqual([undefined]);
});

it.each(['packaged', 'drive app'])(
  'calls an app export and types its failure: %s',
  async kind => {
    const f = frame();
    vi.stubGlobal('window', f.window);
    const store = kind === 'packaged' ? new ViewStore() : driveAppStore(f);

    const ok = store.callExport('atomic:example/counter@1', 'increment', {
      n: 1,
    });
    const request = f.parent.postMessage.mock.calls[0][0];
    expect(isViewRequest(request)).toBe(true);
    expect(request).toMatchObject({
      op: 'call',
      args: {
        interface: 'atomic:example/counter@1',
        function: 'increment',
        args: { n: 1 },
      },
    });
    f.reply({
      type: 'atomic.view.response',
      version: 1,
      id: request.id,
      result: { value: 2 },
    });
    expect(await ok).toEqual({ value: 2 });

    const failed = store.callExport('atomic:nobody/none@1', 'x');
    const second = f.parent.postMessage.mock.calls[1][0];
    f.reply({
      type: 'atomic.view.response',
      version: 1,
      id: second.id,
      error: 'nobody provides it',
      code: 'not-found',
    });
    await expect(failed).rejects.toMatchObject({
      name: 'HostError',
      code: 'not-found',
      message: 'nobody provides it',
    });
  },
);

it.each(['packaged', 'drive app'])(
  'uses the shared protocol for confirmed imports, Blob exports and scoped note links: %s',
  async kind => {
    const f = frame();
    vi.stubGlobal('window', f.window);
    const store = kind === 'packaged' ? new ViewStore() : driveAppStore(f);

    const respond = (op: string, args: unknown, result: unknown) => {
      const request = f.parent.postMessage.mock.calls.at(-1)![0];
      expect(isViewRequest(request)).toBe(true);
      expect(request).toMatchObject({ op, args });
      f.reply({
        type: 'atomic.view.response',
        version: 1,
        id: request.id,
        result,
      });
    };

    const imported = store.ui.fetchPublicDocument('https://example.com/recipe');
    const document = {
      text: '<h1>Recipe</h1>',
      url: 'https://example.com/final',
    };
    respond(
      'fetchPublicDocument',
      { url: 'https://example.com/recipe' },
      document,
    );
    expect(await imported).toEqual(document);
    const cancelled = store.ui.fetchPublicDocument(
      'https://example.com/recipe',
    );
    respond('fetchPublicDocument', { url: 'https://example.com/recipe' }, null);
    expect(await cancelled).toBeNull();
    const blob = new Blob(['exported data']);
    const downloaded = store.ui.download(blob, 'notes.txt');
    respond('download', { blob, name: 'notes.txt' }, null);
    expect(await downloaded).toBeUndefined();

    for (const note of ['note/with?url=characters#fragment', null]) {
      const linked = store.ui.replaceAppRoute({ note });
      respond('replaceAppRoute', { note }, null);
      expect(await linked).toBeUndefined();
    }
  },
);
