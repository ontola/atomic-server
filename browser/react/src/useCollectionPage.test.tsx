import type { Collection } from '@tomic/lib';
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useCollectionPage } from './useCollectionPage.js';

const fake = (read: () => Promise<string[]>) =>
  ({ getMembersOnPage: read }) as unknown as Collection;

describe('useCollectionPage', () => {
  it('ignores a slow read for an earlier collection', async () => {
    let finishOld: (members: string[]) => void = () => undefined;
    const old = fake(
      () => new Promise<string[]>(resolve => (finishOld = resolve)),
    );
    const next = fake(async () => ['a']);

    const { result, rerender } = renderHook(
      ({ collection }) => useCollectionPage(collection, 0),
      { initialProps: { collection: old } },
    );

    rerender({ collection: next });
    await waitFor(() => expect(result.current).toEqual(['a']));

    finishOld([]);
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(result.current).toEqual(['a']);
  });
});

it('drops resolved members immediately on a scope or page switch', async () => {
  const old = fake(async () => ['old']);
  const next = fake(() => new Promise(() => {}));
  const { result, rerender } = renderHook(
    ({
      collection,
      page,
    }: {
      collection: Collection | undefined;
      page: number;
    }) => useCollectionPage(collection, page),
    {
      initialProps: { collection: old, page: 0 } as {
        collection: Collection | undefined;
        page: number;
      },
    },
  );
  await waitFor(() => expect(result.current).toEqual(['old']));
  rerender({ collection: old, page: 1 });
  expect(result.current).toEqual([]);
  await waitFor(() => expect(result.current).toEqual(['old']));
  rerender({ collection: next, page: 1 });
  expect(result.current).toEqual([]);
  rerender({ collection: undefined, page: 1 });
  expect(result.current).toEqual([]);
});
