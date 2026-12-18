import { isAtomicIdentifier, isNotFound, type Store } from '@tomic/lib';
import { desktopDriveRoute } from '../managed/desktopDrive';

const latest = new WeakMap<Store, symbol>();

/**
 * An inbox row can cache a miss on the embedded node while the selected
 * drive's Cloud Server is still being discovered. The inbox lives in the
 * private drive, so its parent is not evidence of where its target lives.
 * Only retry a clicked item against the selected route. Never probe a list
 * of other drives or send the target to a directory.
 */
export async function prepareNotificationTarget(
  store: Store,
  target: string,
): Promise<'open' | 'missing' | 'cancelled'> {
  const attempt = Symbol();
  latest.set(store, attempt);
  const drive = store.getDrive();
  if (!drive || !isAtomicIdentifier(target)) return 'open';
  const route = desktopDriveRoute(store, drive);
  if (!route) return 'open';
  const initialServer = store.getServerUrl();

  const current = () =>
    latest.get(store) === attempt &&
    desktopDriveRoute(store, drive) === route &&
    store.getServerUrl() === (route.origin ?? initialServer);

  if (!route.origin && route.pending) await route.pending;
  if (!current()) return 'cancelled';

  const cached = store.resources.get(store.normalizeSubject(target));
  if (cached?.isReady() && cached.getEntries().length) return 'open';

  try {
    const resource = await store.fetchResourceFromServer(target, {
      noWebSocket: true,
      setLoading: true,
    });
    if (!current()) return 'cancelled';

    // Let the resource page handle access requests and connection errors.
    return isNotFound(resource.error) ||
      (resource.isReady() && !resource.getEntries().length)
      ? 'missing'
      : 'open';
  } catch (error) {
    if (!current()) return 'cancelled';

    return error instanceof Error && isNotFound(error) ? 'missing' : 'open';
  }
}
