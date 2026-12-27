import { createContext, useContext, useEffect, useState } from 'react';

/** Whether a file or picture at `address` may be loaded without a question. */
export type MayLoadFile = (
  address: string,
  blob?: unknown,
  chunks?: unknown,
) => Promise<boolean>;

/**
 * Set around what an app opened: a file there that may not be loaded shows a
 * placeholder. Without it everything is loaded.
 */
export const MayLoadFileContext = createContext<MayLoadFile | undefined>(
  undefined,
);

/** Undefined until it is decided: load nothing before that. */
export function useMayLoadFile(
  address: string | undefined,
  blob?: unknown,
  chunks?: unknown,
): boolean | undefined {
  const mayLoad = useContext(MayLoadFileContext);
  // The list of chunks can be a new array on every render.
  const key = JSON.stringify([address, blob, chunks]);
  const [decided, setDecided] = useState<{ key: string; allowed: boolean }>();

  useEffect(() => {
    if (!mayLoad || !address) return;

    let cancelled = false;
    const [, ...stored] = JSON.parse(key) as unknown[];

    mayLoad(address, ...stored)
      .catch(() => false)
      .then(allowed => {
        if (!cancelled) setDecided({ key, allowed });
      });

    return () => {
      cancelled = true;
    };
  }, [mayLoad, address, key]);

  if (!mayLoad || !address) return true;

  return decided?.key === key ? decided.allowed : undefined;
}
