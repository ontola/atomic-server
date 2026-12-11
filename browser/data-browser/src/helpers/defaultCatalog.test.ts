import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { compiledAtomicWasm } from './wasmUrls';

vi.mock('./wasmUrls', () => ({ compiledAtomicWasm: vi.fn() }));

const wasm = {} as WebAssembly.Module;
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

it('waits for compiled WASM and shares only a complete catalog across new workers', async () => {
  const compile = Promise.withResolvers<WebAssembly.Module>();
  const body = Promise.withResolvers<ArrayBuffer>();
  const read = vi.fn(() => body.promise);
  vi.mocked(compiledAtomicWasm).mockReturnValue(compile.promise);
  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    headers: new Headers({ 'Content-Type': 'application/octet-stream' }),
    arrayBuffer: read,
  });
  vi.stubGlobal('fetch', fetch);
  const { preloadDefaultCatalog, getDefaultCatalog } =
    await import('./defaultCatalog');
  preloadDefaultCatalog();
  preloadDefaultCatalog();
  await Promise.resolve();
  expect(fetch).not.toHaveBeenCalled();
  expect(getDefaultCatalog()).toBeUndefined();

  compile.resolve(wasm);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  expect(getDefaultCatalog()).toBeUndefined();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('catalog'),
    { priority: 'low' },
  );
  body.resolve(new Uint8Array([5, 6]).buffer);
  await vi.waitFor(() =>
    expect(getDefaultCatalog()).toEqual(new Uint8Array([5, 6])),
  );
  preloadDefaultCatalog();
  expect(compiledAtomicWasm).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['sync', 'rejected', 'unavailable'])(
  'skips the catalog when the required WASM is %s',
  async mode => {
    vi.mocked(compiledAtomicWasm).mockImplementation(() => {
      if (mode === 'sync') throw new Error('disabled');
      if (mode === 'rejected') return Promise.reject(new Error('offline'));

      return Promise.resolve(undefined);
    });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { preloadDefaultCatalog, getDefaultCatalog } =
      await import('./defaultCatalog');
    preloadDefaultCatalog();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(compiledAtomicWasm).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(getDefaultCatalog()).toBeUndefined();
  },
);

it.each(['offline', 'missing', 'html', 'partial', 'empty'])(
  'leaves the importer available for a %s response',
  async mode => {
    vi.mocked(compiledAtomicWasm).mockResolvedValue(wasm);
    const read = vi.fn(async () => {
      if (mode === 'partial') throw new Error('interrupted body');

      return new ArrayBuffer(0);
    });
    const fetch = vi.fn(async () => {
      if (mode === 'offline') throw new Error('network unavailable');

      return {
        ok: mode !== 'missing',
        headers: new Headers({
          'Content-Type':
            mode === 'html'
              ? 'text/html; charset=utf-8'
              : 'application/octet-stream',
        }),
        arrayBuffer: read,
      };
    });
    vi.stubGlobal('fetch', fetch);
    const { preloadDefaultCatalog, getDefaultCatalog } =
      await import('./defaultCatalog');
    preloadDefaultCatalog();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fetch).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(
      mode === 'partial' || mode === 'empty' ? 1 : 0,
    );
    expect(getDefaultCatalog()).toBeUndefined();
  },
);
