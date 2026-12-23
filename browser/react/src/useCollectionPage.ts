import { Collection } from '@tomic/lib';
import { useEffect, useState } from 'react';

const empty: string[] = [];

/** Pass undefined while useCollection is still showing an earlier query. */
export function useCollectionPage(
  collection: Collection | undefined,
  page: number,
) {
  return useMembers(collection, page);
}

/** Load every member for views that group the entire result, such as a board. */
export function useAllMembers(collection: Collection | undefined): string[] {
  return useMembers(collection, 'all');
}

function useMembers(collection: Collection | undefined, page: number | 'all') {
  const [result, setResult] = useState<{
    source: Collection;
    page: number | 'all';
    items: string[];
  }>();
  // A refresh replaces the proxy, not the underlying collection. Keep its
  // rows during that refresh, never across queries or page numbers.
  const source = collection?.__internalObject ?? collection;
  const total = page === 'all' ? collection?.totalMembers : undefined;

  useEffect(() => {
    if (!collection || !source) return;
    let stale = false;

    const members =
      page === 'all'
        ? collection.getAllMembers()
        : collection.getMembersOnPage(page);

    void members
      .then(items => {
        if (!stale) setResult({ source, page, items });
      })
      .catch(() => undefined);

    return () => {
      stale = true;
    };
  }, [collection, source, page, total]);

  return result && result.source === source && result.page === page
    ? result.items
    : empty;
}
