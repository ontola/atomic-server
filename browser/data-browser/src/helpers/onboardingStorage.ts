interface OnboardingStore {
  waitForClientDb(timeoutMs: number): Promise<boolean>;
  waitForServerConnected?(timeoutMs: number): Promise<boolean>;
  getClientDb():
    | { waitForInit(): Promise<boolean>; initError?: Error | null }
    | undefined;
}

let storageScreens = 0;

/**
 * Called while a screen that reports a storage failure itself is mounted, so
 * the same failure is not also toasted and reported as an error. Returns the
 * release function.
 */
export function ownStorageErrors(): () => void {
  storageScreens++;

  return () => {
    storageScreens--;
  };
}

export const storageErrorsOwned = () => storageScreens > 0;

/**
 * `GET /server` names itself `internal:/server` on older nodes and by its
 * resolved URL (`<origin>/server`) on newer ones.
 */
function isServerResourceId(id: unknown): boolean {
  if (typeof id !== 'string') return false;

  if (id === 'internal:/server') return true;

  try {
    return new URL(id).pathname === '/server';
  } catch {
    return false;
  }
}

/** Check the actual storage engine, including worker OPFS access, before signup. */
export async function checkOnboardingStorage(
  store: OnboardingStore,
  nativeNodeOrigin?: string,
  fetchNode: typeof fetch = fetch,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      (async () => {
        if (nativeNodeOrigin) {
          // Tauri persists in its embedded node and deliberately has no ClientDb.
          // The webview can load before that node has finished starting.
          while (true) {
            let nodeReady = false;

            try {
              const response = await fetchNode(`${nativeNodeOrigin}/server`, {
                headers: { Accept: 'application/json' },
              });
              const node = await response.json();
              nodeReady = response.ok && isServerResourceId(node?.['@id']);
            } catch {
              // Keep trying until the shared deadline below.
            }

            if (nodeReady) {
              // HTTP can answer before the Store's authenticated WebSocket
              // connects. An offline save has no browser database in Tauri.
              if (
                !store.waitForServerConnected ||
                !(await store.waitForServerConnected(20_000))
              ) {
                throw new Error('The local node is not connected.');
              }

              return;
            }

            await new Promise(resolve => setTimeout(resolve, 250));
          }
        } else {
          await store.waitForClientDb(20_000);
          const db = store.getClientDb();

          if (!db || !(await db.waitForInit())) {
            throw (
              db?.initError ??
              new Error('Local storage could not be initialized.')
            );
          }
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                nativeNodeOrigin
                  ? 'The local node is taking too long to start.'
                  : 'Local storage is taking too long to initialize.',
              ),
            ),
          20_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
