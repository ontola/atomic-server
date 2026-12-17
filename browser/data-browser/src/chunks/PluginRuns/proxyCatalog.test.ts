// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fallbackPlatformName,
  fetchProxyAppIndex,
  fetchProxyPlatforms,
  parseProxyAppIndex,
  parseProxyPlatforms,
  useProxyCatalog,
  visibleProxyPlatforms,
} from './proxyCatalog';

describe('parseProxyPlatforms', () => {
  it('parses the legacy catalog array and deduplicates platform IDs', () => {
    expect(
      parseProxyPlatforms(['github-issues', 'pets', 'github-issues']),
    ).toEqual(['github-issues', 'pets']);
  });

  it('rejects malformed or non-array proxy responses', () => {
    expect(() => parseProxyPlatforms({ platforms: ['pets'] })).toThrow(
      'expected an array',
    );
    expect(() => parseProxyPlatforms(['pets', '../bad'])).toThrow(
      'Invalid integration proxy catalog platform ID',
    );
  });
});

describe('fetchProxyPlatforms', () => {
  it('uses the configured proxy origin, without credentials', async () => {
    const transport = vi.fn(async () => ({
      ok: true,
      json: async () => ['github-issues', 'google-calendar'],
    })) as unknown as typeof fetch;

    expect(
      await fetchProxyPlatforms('https://proxy.example', { transport }),
    ).toEqual(['github-issues', 'google-calendar']);
    expect(transport).toHaveBeenCalledWith(
      'https://proxy.example/catalog',
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      }),
    );
  });

  it('reports failures rather than presenting an empty catalog', async () => {
    const transport = vi.fn(async () => ({
      ok: false,
      status: 503,
    })) as unknown as typeof fetch;

    await expect(
      fetchProxyPlatforms('https://proxy.example', { transport }),
    ).rejects.toThrow('HTTP 503');
  });
});

describe('structured proxy app index', () => {
  const entry = {
    version: 1,
    platforms: [
      {
        id: 'github-issues',
        name: 'GitHub',
        description: 'Sync repository issues',
        document: '/catalog/github-issues.yaml',
      },
    ],
  };

  it('parses service metadata without permitting arbitrary document URLs', () => {
    expect(parseProxyAppIndex(entry)).toEqual(entry.platforms);
    expect(() =>
      parseProxyAppIndex({
        ...entry,
        platforms: [
          { ...entry.platforms[0], document: 'https://evil.example' },
        ],
      }),
    ).toThrow('Invalid proxy platform document path');
  });

  it('uses the new endpoint when available', async () => {
    const transport = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => entry,
    })) as unknown as typeof fetch;
    expect(
      await fetchProxyAppIndex('https://proxy.example', { transport }),
    ).toEqual(entry.platforms);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledWith(
      'https://proxy.example/catalog/apps',
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      }),
    );
  });

  it('accepts a provider with a null OpenAPI description', () => {
    const [platform] = entry.platforms;

    expect(
      parseProxyAppIndex({
        version: 1,
        platforms: [{ ...platform, description: null }],
      }),
    ).toEqual([
      { id: platform.id, name: platform.name, document: platform.document },
    ]);
  });

  it('falls back only on 404 from an older proxy', async () => {
    const transport = vi.fn(async (url: string) =>
      url.endsWith('/catalog/apps')
        ? { ok: false, status: 404 }
        : { ok: true, status: 200, json: async () => ['pets'] },
    ) as unknown as typeof fetch;
    expect(
      await fetchProxyAppIndex('https://proxy.example', { transport }),
    ).toEqual([{ id: 'pets', name: 'Pets' }]);
  });

  it('surfaces transient failures instead of treating them as an empty catalog', async () => {
    const transport = vi.fn(async () => ({
      ok: false,
      status: 503,
    })) as unknown as typeof fetch;
    await expect(
      fetchProxyAppIndex('https://proxy.example', { transport }),
    ).rejects.toThrow('HTTP 503');
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

vi.mock('@helpers/integrationProxy', () => ({
  useIntegrationProxy: () => 'https://proxy.example',
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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

describe('names for proxies without an app index', () => {
  it('reads an ID as a sentence-case name and never keeps a table of brands', () => {
    expect(fallbackPlatformName('github-issues')).toBe('Github issues');
    expect(fallbackPlatformName('pets')).toBe('Pets');
    expect(fallbackPlatformName('')).toBe('');
  });
});

describe('bounded catalog discovery', () => {
  it('aborts a stalled catalog after fifteen seconds and exposes an error', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url, options: RequestInit) => {
        signal = options.signal ?? undefined;

        return new Promise(() => {});
      }),
    );
    const { result } = renderHook(useProxyCatalog);
    await act(() => vi.advanceTimersByTimeAsync(14_999));
    expect(result.current.status).toBe('loading');
    expect(signal?.aborted).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(result.current).toEqual({
      status: 'error',
      origin: 'https://proxy.example',
      message: 'Catalog request timed out',
    });
    expect(signal?.aborted).toBe(true);
  });

  it('ignores a response that arrives after the timeout', async () => {
    vi.useFakeTimers();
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
    const { result } = renderHook(useProxyCatalog);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await act(async () => {
      finish(new Response(JSON.stringify({ version: 1, platforms: [] })));
    });
    expect(result.current.status).toBe('error');
  });

  it('cancels the timeout when the catalog succeeds', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              version: 1,
              platforms: [{ id: 'notion', name: 'Notion' }],
            }),
          ),
      ),
    );
    const { result } = renderHook(useProxyCatalog);
    await act(async () => {});
    expect(result.current.status).toBe('ready');
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(result.current.status).toBe('ready');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts the outstanding request and removes its timer on unmount', () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url, options: RequestInit) => {
        signal = options.signal ?? undefined;

        return new Promise(() => {});
      }),
    );
    const { unmount } = renderHook(useProxyCatalog);
    unmount();
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
