import { useEffect, useMemo, useState } from 'react';

/** Rank chats, local hits and server results together if they arrive quickly.
 * Allow a short head start for the main index before showing partial hits.
 * The complete response is always released immediately.
 * Only offer creation actions early if the search has actually finished. */
export function useWaitingForHits(
  key: string,
  pending: boolean,
  hasHits: boolean,
) {
  const request = useMemo(() => ({ key }), [key]);
  const [elapsed, setElapsed] = useState<{
    request: typeof request;
    empty: boolean;
  }>();

  useEffect(() => {
    if (!pending) return;
    const local = setTimeout(() => setElapsed({ request, empty: false }), 48);
    const empty = setTimeout(() => setElapsed({ request, empty: true }), 500);

    return () => {
      clearTimeout(local);
      clearTimeout(empty);
    };
  }, [request, pending]);

  return (
    pending && (elapsed?.request !== request || (!hasHits && !elapsed.empty))
  );
}
