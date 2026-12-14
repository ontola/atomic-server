// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCatalogViews } from './CatalogViews';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.removeItem('view-catalog-url');
});

it('searches only external views from the configured catalog, without fetching their code', async () => {
  const url = 'https://views.test/read-only/catalog.json';
  localStorage.setItem('view-catalog-url', url);
  const view = {
    type: 'collection-view',
    id: 'events',
    name: 'Events',
    description: 'Compare deadlines',
    readOnly: true,
    bindings: { due: { match: [{ datatype: 'date' }] } },
    bundle: { url: './view.js', version: '1.0.0', sha256: '0'.repeat(64) },
  };
  const fetchCatalog = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      version: 1,
      entries: [
        view,
        { ...view, id: 'editable', readOnly: false },
        {
          ...view,
          id: 'other',
          bundle: { ...view.bundle, url: 'https://other.test/view.js' },
        },
      ],
    }),
  );
  const { result, rerender } = renderHook(query => useCatalogViews(query), {
    initialProps: 'deadlines',
  });
  await waitFor(() =>
    expect(result.current?.map(v => v.id)).toEqual(['events']),
  );
  rerender('unknown');
  expect(result.current).toEqual([]);
  rerender('');
  expect(result.current).toHaveLength(1);
  expect(fetchCatalog).toHaveBeenCalledTimes(1);
  expect(fetchCatalog).toHaveBeenCalledWith(url, { credentials: 'omit' });
});

it('keeps the Apps page usable if the views catalog is unavailable', async () => {
  localStorage.setItem(
    'view-catalog-url',
    'https://views.test/unavailable.json',
  );
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  const { result } = renderHook(() => useCatalogViews(''));
  await waitFor(() => expect(result.current).toEqual([]));
});
