import { appBuildingSince } from '@tomic/lib';
import { useStore } from '@tomic/react';
import { useEffect, useState } from 'react';

/** Without a sign of work for this long, whoever was building it has gone:
 *  a tab that closed can't say so itself. */
export const BUILD_STOPPED_AFTER_MS = 10 * 60_000;

/** `unknown` while it is being looked up. */
export type AppBuildState = 'unknown' | 'ready' | 'building' | 'stopped';

/** Whether an app can be opened, or is still being built (`building-since`). */
export function useAppBuilding(
  app: string,
  drive: string | undefined,
): AppBuildState {
  const store = useStore();
  const [found, setFound] = useState<{ app: string; state: AppBuildState }>();

  useEffect(() => {
    if (!drive) return;

    let live = true;
    let latest = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const look = async () => {
      latest += 1;
      const turn = latest;
      const since = await appBuildingSince(store, drive, app).catch(
        () => undefined,
      );

      if (!live || turn !== latest) return;

      clearTimeout(timer);

      if (since === undefined) return setFound({ app, state: 'ready' });

      const left = since + BUILD_STOPPED_AFTER_MS - Date.now();
      setFound({ app, state: left > 0 ? 'building' : 'stopped' });

      if (left > 0) timer = setTimeout(look, left);
    };

    void look();
    const unsubscribe = store.subscribe(app, () => void look());

    return () => {
      live = false;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [store, app, drive]);

  return found?.app === app ? found.state : 'unknown';
}
