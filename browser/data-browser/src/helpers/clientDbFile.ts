/** The one database every identity shared before each got its own. The worker
 *  moves it into the first database it opens. */
const LEGACY_DB_NAME = 'atomic_data.redb';

/**
 * Whether the local database `dbName` does not exist yet. The name is the name
 * of its file in OPFS. Ask before starting the worker, which creates it.
 *
 * Only a definite "not found" counts: when in doubt the database is taken to
 * hold data, and is read before the server.
 */
export async function clientDbFileIsNew(dbName: string): Promise<boolean> {
  try {
    const root = await navigator.storage.getDirectory();
    const missing = await Promise.all(
      [dbName, LEGACY_DB_NAME].map(name =>
        root.getFileHandle(name).then(
          () => false,
          // Without the ignore, the build translates the name and no error
          // matches it.
          e =>
            (e as DOMException | undefined)?.name ===
            /* @wc-ignore */ 'NotFoundError',
        ),
      ),
    );

    return missing.every(Boolean);
  } catch {
    return false;
  }
}
