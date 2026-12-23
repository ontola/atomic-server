import { Collection } from '@tomic/lib';
import { useEffect, useState } from 'react';

const empty: string[] = [];

/** Pass undefined while useCollection is still showing an earlier query. */
export function useCollectionPage(
  collection: Collection | undefined,
  page: number,
) {
  const [result, setResult] = useState<{
    source: Collection;
    page: number;
    items: string[];
  }>();
  // A refresh replaces the proxy, not the underlying collection. Keep its
  // rows during that refresh, never across queries or page numbers.
  const source = collection?.__internalObject ?? collection;

  useEffect(() => {
    if (!collection || !source) return;
    let stale = false;

    collection.getMembersOnPage(page).then(items => {
      if (!stale) setResult({ source, page, items });
    });

    return () => {
      stale = true;
    };
  }, [collection, source, page]);

  return result && result.source === source && result.page === page
    ? result.items
    : empty;
}
