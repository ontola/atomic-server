import { afterEach, describe, expect, it, vi } from 'vitest';
import { server, BLOB, type Store } from '@tomic/lib';
import { appUploadFile, atomicFileDownload, readViewFile } from './viewFiles';

const origin = 'https://atomic.example';
const hash = 'a'.repeat(64);
const path = `/download/files/${hash}`;

afterEach(() => vi.unstubAllGlobals());

function fileStore(properties: Record<string, unknown> = {}) {
  return {
    getResource: vi.fn(async () => ({
      subject: 'did:ad:file',
      hasClasses: (subject: string) => subject === server.classes.file,
      get: (property: string) =>
        ({
          [BLOB]: `did:ad:blob:${hash}`,
          [server.properties.mimetype]: 'text/plain',
          ...properties,
        })[property],
    })),
    getClientDb: () => undefined,
    getServerUrl: () => origin,
  } as unknown as Store;
}

const read = (store: Store) => readViewFile(store, 'did:ad:file', () => {});

describe('app file access', () => {
  it('only uses the connected Atomic node and its content-addressed path', () => {
    expect(
      atomicFileDownload(origin, `https://elsewhere.test${path}`),
    ).toBeUndefined();
    expect(atomicFileDownload(origin, `${origin}${path}?q=3`)).toBeUndefined();
    expect(atomicFileDownload(origin, `${origin}/app/show`)).toBeUndefined();
    expect(atomicFileDownload(origin, `${origin}${path}`)?.href).toBe(
      origin + path,
    );
    expect(
      atomicFileDownload(origin, 'https://elsewhere.test/url', hash)?.href,
    ).toBe(origin + path);
  });

  it('reads a local File only after authorizing both subjects', async () => {
    const authorizeRead = vi.fn(async () => {});
    const getBlob = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const store = {
      getResource: async () => ({
        subject: 'did:ad:file',
        hasClasses: (classSubject: string) =>
          classSubject === server.classes.file,
        get: (property: string) =>
          ({
            [BLOB]: `did:ad:blob:${hash}`,
            [server.properties.mimetype]: 'image/png',
          })[property],
      }),
      getClientDb: () => ({ getBlob }),
    } as unknown as Store;
    const result = await readViewFile(
      store,
      'file alias',
      () => {},
      authorizeRead,
    );
    expect(authorizeRead.mock.calls).toEqual([['file alias'], ['did:ad:file']]);
    expect(result?.type).toBe('image/png');
    expect(new Uint8Array(await result!.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(getBlob).toHaveBeenCalledOnce();

    authorizeRead.mockRejectedValueOnce(new Error('Denied'));
    await expect(
      readViewFile(store, 'file alias', () => {}, authorizeRead),
    ).rejects.toThrow('Denied');
    expect(getBlob).toHaveBeenCalledOnce();
  });

  it('accepts a browser File for upload', () => {
    const file = new File(['abc'], 'example.txt');
    expect(appUploadFile(file)).toBe(file);
    expect(() => appUploadFile({ name: file.name, size: 3 })).toThrow(
      'Select a file',
    );
  });

  it('accepts exactly 50 MB and refuses a larger upload before reading bytes', () => {
    const file = new File([], 'large.bin');
    Object.defineProperty(file, 'size', {
      value: 50_000_000,
      configurable: true,
    });
    expect(appUploadFile(file)).toBe(file);
    Object.defineProperty(file, 'size', { value: 50_000_001 });
    expect(() => appUploadFile(file)).toThrow('50 MB');
  });

  it.each([
    `${origin}${path}?q=3`,
    `${origin}${path}#fragment`,
    `https://user:password@atomic.example${path}`,
    `http://atomic.example${path}`,
    `https://atomic.example:444${path}`,
    `${origin}/download/files/${'A'.repeat(64)}`,
    `${origin}/download/files/${hash}/extra`,
    `data:text/plain,${hash}`,
    'not a URL',
  ])('refuses an unsafe metadata download target: %s', url => {
    expect(atomicFileDownload(origin, url)).toBeUndefined();
  });

  it('prefers local bytes and never asks the network', async () => {
    const store = fileStore();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    Object.assign(store, {
      getClientDb: () => ({ getBlob: async () => new Uint8Array([65]) }),
    });
    expect(await (await read(store))?.text()).toBe('A');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects oversized metadata before reading local or network bytes', async () => {
    const store = fileStore({ [server.properties.filesize]: 50_000_001 });
    const getBlob = vi.fn();
    vi.stubGlobal('fetch', vi.fn());
    Object.assign(store, { getClientDb: () => ({ getBlob }) });
    await expect(read(store)).rejects.toThrow('50 MB');
    expect(getBlob).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('bounds local bytes even when metadata understates the size', async () => {
    const store = fileStore({ [server.properties.filesize]: 1 });
    Object.assign(store, {
      getClientDb: () => ({ getBlob: async () => new Uint8Array(50_000_001) }),
    });
    await expect(read(store)).rejects.toThrow('50 MB');
  });

  it('does not fetch when the device has no connected node', async () => {
    const store = fileStore();
    Object.assign(store, { noServer: true });
    vi.stubGlobal('fetch', vi.fn());
    expect(await read(store)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('only fetches the connected canonical route, without credentials or redirects', async () => {
    const store = fileStore({
      [server.properties.downloadUrl]: 'https://elsewhere.test/track',
    });
    const response = new Response('original bytes', {
      headers: { 'content-disposition': 'attachment; filename="original.txt"' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );
    const signal = new AbortController().signal;
    const result = await readViewFile(
      store,
      'did:ad:file',
      () => {},
      undefined,
      signal,
    );
    expect(await result?.text()).toBe('original bytes');
    expect(result?.type).toBe('text/plain');
    expect(fetch).toHaveBeenCalledWith(new URL(origin + path), {
      credentials: 'omit',
      redirect: 'error',
      signal,
    });
  });

  it.each([404, 200])(
    'does not expose missing files or UI fallback responses (%s)',
    async status => {
      const cancel = vi.fn();
      const body = new ReadableStream({ cancel });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(body, { status })),
      );
      expect(await read(fileStore())).toBeUndefined();
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it('reports a server refusal instead of exposing its body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('private error', { status: 403 })),
    );
    await expect(read(fileStore())).rejects.toThrow('Could not read the file');
  });

  it('cancels a stream that exceeds 50 MB despite missing size metadata', async () => {
    const cancel = vi.fn();
    const chunk = new Uint8Array(1_000_000);
    const body = new ReadableStream({
      pull: controller => controller.enqueue(chunk),
      cancel,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(body, {
            headers: { 'content-disposition': 'attachment' },
          }),
      ),
    );
    await expect(read(fileStore())).rejects.toThrow('50 MB');
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it('does not release local bytes if the session changed while loading them', async () => {
    let active = true;
    const store = fileStore();
    Object.assign(store, {
      getClientDb: () => ({
        getBlob: async () => {
          active = false;

          return new Uint8Array([65]);
        },
      }),
    });
    await expect(
      readViewFile(store, 'did:ad:file', () => {
        if (!active) throw new Error('Session changed');
      }),
    ).rejects.toThrow('Session changed');
  });

  it.each(['headers', 'stream'])(
    'cancels when the session changes while awaiting %s',
    async phase => {
      let active = true;
      const cancel = vi.fn();
      const body = new ReadableStream(
        {
          pull: controller => {
            active = false;
            controller.enqueue(new Uint8Array([65]));
          },
          cancel,
        },
        // Only pull when read() is called, so this models a session changing
        // while the network is delivering a chunk rather than a check count.
        { highWaterMark: 0 },
      );
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          if (phase === 'headers') active = false;

          return new Response(body, {
            headers: { 'content-disposition': 'attachment' },
          });
        }),
      );
      await expect(
        readViewFile(fileStore(), 'did:ad:file', () => {
          if (!active) throw new Error('Session changed');
        }),
      ).rejects.toThrow('Session changed');
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    },
  );
});
