import { appBuildingSince } from '@tomic/lib';
import { useStore } from '@tomic/react';
import { useEffect, useState } from 'react';

/** Without a sign of work for this long, whoever was building it has gone:
 *  a tab that closed can't say so itself. */
export const BUILD_STOPPED_AFTER_MS = 10 * 60_000;

/** `unknown` while it is being looked up. */
export type AppBuildState = 'unknown' | 'ready' | 'building' | 'stopped';

/** Follows what was last heard of a builder: working on it, or gone. Without a
 *  time, there is nothing to wait for. */
export function useBuildState(
  since: number | undefined,
): Exclude<AppBuildState, 'unknown'> {
  const until =
    since === undefined ? undefined : since + BUILD_STOPPED_AFTER_MS;
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (until === undefined) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.max(0, until - Date.now()),
    );

    return () => clearTimeout(timer);
  }, [until]);

  if (until === undefined) return 'ready';

  return until <= now ? 'stopped' : 'building';
}

/** Whether an app can be opened, or is still being built (`building-since`). */
export function useAppBuilding(
  app: string,
  drive: string | undefined,
): AppBuildState {
  const store = useStore();
  const [found, setFound] = useState<{ app: string; since?: number }>();
  const state = useBuildState(found?.since);

  useEffect(() => {
    if (!drive) return;

    let live = true;
    let latest = 0;

    const look = async () => {
      latest += 1;
      const turn = latest;
      const since = await appBuildingSince(store, drive, app).catch(
        () => undefined,
      );

      if (live && turn === latest) setFound({ app, since });
    };

    void look();
    const unsubscribe = store.subscribe(app, () => void look());

    return () => {
      live = false;
      unsubscribe();
    };
  }, [store, app, drive]);

  return found?.app === app ? state : 'unknown';
}
