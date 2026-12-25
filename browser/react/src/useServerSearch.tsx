import { removeCachedSearchResults, SearchOpts } from '@tomic/lib';
import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { useStore } from './index.js';
import { useDebounce } from './useDebounce.js';
import { useOnValueChange } from './helpers/useOnValueChange.js';

interface SearchResults {
  /** Subject URLs for resources that match the query */
  results: string[];
  loading: boolean;
  error?: Error;
  /** Matches may be missing, because too many resources contain the words to
   * check them all. Another word in the query helps. */
  incomplete: boolean;
}

interface SearchOptsHook extends SearchOpts {
  /**
   * Debouncing makes queries slower, but prevents sending many request. Number
   * respresents milliseconds.
   */
  debounce?: number;
  allowEmptyQuery?: boolean;
  /** Clear stale hits immediately for keyboard-selectable results. */
  resetOnChange?: boolean;
}

/** Escape values for use in filter string */
export const escapeFilterValue = (value: string) =>
  value.replace(/[+^`:{}"[\]()!\\*\s]/gm, '\\$&');

/** Pass a query to search the current server */
export function useServerSearch(
  query: string | undefined,
  opts: SearchOptsHook = {},
): SearchResults {
  const {
    debounce = 50,
    allowEmptyQuery = false,
    resetOnChange = false,
    ...searchOpts
  } = opts;
  const store = useStore();
  const [results, setResults] = useState<string[]>([]);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  // The search that was incomplete, so that it never says so about another.
  const [incompleteSearch, setIncompleteSearch] = useState<string>();
  const immediate = resetOnChange && debounce === 0;
  // Keep the debounce input stable when bypassed. A zero-delay timer would
  // otherwise render the whole palette again for a value it never reads.
  const delayed = useDebounce(immediate ? undefined : query, debounce);
  const debouncedQuery = (immediate ? query : delayed) ?? '';

  // Inline options are a new object each render. Only data affects the
  // query signature. The hook supplies its own callbacks below.
  const searchOptsKey = JSON.stringify(searchOpts);
  const memoizedSearchOpts = useMemo<SearchOpts>(
    () => JSON.parse(searchOptsKey),
    [searchOptsKey],
  );
  const searchKey = JSON.stringify([debouncedQuery, searchOptsKey]);

  useOnValueChange(
    () => {
      if (resetOnChange) {
        setResults([]);
        setError(undefined);
        setLoading(!!debouncedQuery || allowEmptyQuery);

        return;
      }

      if (debouncedQuery) {
        setLoading(true);
      }

      if (!debouncedQuery && !allowEmptyQuery) {
        setResults([]);
        setLoading(false);
      }
    },
    [
      debouncedQuery,
      allowEmptyQuery,
      resetOnChange ? searchOptsKey : undefined,
    ],
    resetOnChange,
  );

  const updateResults = useEffectEvent(
    (r: string[], relevantQuery: string, relevantOpts: SearchOpts) => {
      // If the query became empty since the last fetch, don't update the results
      if (
        relevantQuery !== debouncedQuery ||
        relevantOpts !== memoizedSearchOpts
      ) {
        return;
      }

      setResults(r);
    },
  );

  useEffect(() => {
    if (!debouncedQuery && !allowEmptyQuery) {
      return;
    }

    // The server's Tantivy index commits on a throttle (~5s), so a resource
    // created moments ago is not searchable immediately. A single query
    // would miss it and never refresh — the user (or a test) sees no result
    // for something that exists. While results are empty, retry a bounded
    // number of times so a freshly-indexed resource appears on its own.
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const MAX_RETRIES = 4;
    const RETRY_DELAY_MS = 2000;

    const runSearch = (attempt = 0) => {
      // Show local hits right away; `loading` stays true until the server
      // answered, so the UI can combine early results with a pending state.
      const onPartial = (partial: string[]) => {
        if (cancelled || partial.length === 0) {
          return;
        }

        updateResults(partial, debouncedQuery, memoizedSearchOpts);
      };

      let incomplete = false;

      const onIncomplete = () => {
        incomplete = true;
      };

      store
        .search(debouncedQuery, {
          ...memoizedSearchOpts,
          onPartial,
          onIncomplete,
        })
        .then(r => {
          if (cancelled) {
            return;
          }

          updateResults(r, debouncedQuery, memoizedSearchOpts);
          setIncompleteSearch(incomplete ? searchKey : undefined);
          setError(undefined);

          if (r.length === 0 && attempt < MAX_RETRIES) {
            retryTimer = setTimeout(
              () => runSearch(attempt + 1),
              RETRY_DELAY_MS,
            );
          }
        })
        .catch(e => {
          if (cancelled) {
            return;
          }

          setError(e);

          // A *transient* failure (server contention / request timeout under
          // load) must not leave the overlay permanently blank for a resource
          // that exists. Retry on the same bounded schedule as the empty-result
          // path above; only give up — and clear — once retries are exhausted.
          if (attempt < MAX_RETRIES) {
            retryTimer = setTimeout(
              () => runSearch(attempt + 1),
              RETRY_DELAY_MS,
            );
          } else {
            setResults([]);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setLoading(false);
          }
        });
    };

    runSearch();

    return () => {
      cancelled = true;

      if (retryTimer) {
        clearTimeout(retryTimer);
      }
    };
  }, [store, allowEmptyQuery, debouncedQuery, memoizedSearchOpts, searchKey]);

  // Remove cached results when component unmounts.
  useEffect(() => {
    return () => {
      removeCachedSearchResults(store);
    };
  }, [store]);

  if (resetOnChange && (query ?? '') !== debouncedQuery) {
    return {
      results: [],
      loading: !!query || allowEmptyQuery,
      incomplete: false,
    };
  }

  return {
    results,
    loading,
    error,
    incomplete: incompleteSearch === searchKey,
  };
}
