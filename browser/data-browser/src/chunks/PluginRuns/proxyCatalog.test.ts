// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useProxyCatalog, visibleProxyPlatforms } from './proxyCatalog';

vi.mock('@helpers/integrationProxy', () => ({
  useIntegrationProxy: () => 'https://proxy.example',
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('provider search', () => {
  const entries = [
    { id: 'github', name: 'Code hosting', description: 'Repository issues' },
    { id: 'notion', name: 'Notion', description: 'Documents' },
  ];

  it.each(['github', 'GitHub', 'CODE HOSTING', ' repository issues '])(
    'matches the ID, the name and the description: %s',
    query => {
      expect(
        visibleProxyPlatforms(entries, query).map(entry => entry.id),
      ).toEqual(['github']);
    },
  );

  it('lists every entry for an empty search and none for a miss', () => {
    expect(visibleProxyPlatforms(entries, '')).toEqual(entries);
    expect(visibleProxyPlatforms(entries, 'calendar')).toEqual([]);
  });
});

describe('useProxyCatalog', () => {
  it('reads the app index of the configured proxy, without credentials', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        version: 1,
        platforms: [{ id: 'notion', name: 'Notion' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(useProxyCatalog);
    expect(result.current.status).toBe('loading');
    await act(async () => {});
    expect(result.current).toEqual({
      status: 'ready',
      origin: 'https://proxy.example',
      entries: [{ id: 'notion', name: 'Notion' }],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://proxy.example/catalog/apps',
      expect.objectContaining({
        credentials: 'omit',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('reports an unreachable proxy rather than an empty catalog', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 503 })),
    );
    const { result } = renderHook(useProxyCatalog);
    await act(async () => {});
    expect(result.current).toEqual({
      status: 'error',
      origin: 'https://proxy.example',
      message: 'The integration catalog answered HTTP 503',
    });
  });

  it('ignores an answer that arrives after unmount', async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>(resolve => {
            finish = resolve;
          }),
      ),
    );
    const { result, unmount } = renderHook(useProxyCatalog);
    unmount();
    await act(async () => {
      finish(Response.json({ version: 1, platforms: [] }));
    });
    expect(result.current.status).toBe('loading');
  });
});
