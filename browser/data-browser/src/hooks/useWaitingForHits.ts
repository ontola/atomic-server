import { useEffect, useMemo, useState } from 'react';

/** Rank chats, local hits and server results together if they arrive quickly.
 * Release available hits after 100 ms even if a server is still pending.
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
    const local = setTimeout(() => setElapsed({ request, empty: false }), 100);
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
