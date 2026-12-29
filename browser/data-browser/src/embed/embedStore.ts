import {
  Agent,
  NativeClientDb,
  NativeCryptoProvider,
  isNotFound,
  Store,
  server,
  type NativeChannel,
} from '@tomic/react';
import { registerCustomCreateActions } from '../components/forms/NewForm/CustomCreateActions';
import { registerHandlers } from '../handlers';
import { registerCustomDeleteDialogs } from '../components/ResourceContextMenu/customDeleteDialogs';

/**
 * The embed's store: the host app (Rust `atomic_lib`) is its only database and
 * holds the agent's key. There is no server, so nothing is fetched over HTTP
 * and no auth cookie is made (`noServer`): the host signs commits of its agent
 * and nothing else, and a refused signature used to fail the very resource the
 * page had just read. Edits go to the host (`commitTransport`), which keeps and
 * syncs them.
 */
export async function createEmbedStore(
  channel: NativeChannel,
): Promise<{ store: Store; db: NativeClientDb }> {
  const db = new NativeClientDb(channel);
  const agentSubject = (await channel
    .call('agent', [])
    .catch(() => undefined)) as string | undefined;

  const store = new Store({
    // Never used: nothing here connects. A valid origin is all the store wants.
    serverUrl: 'https://embed.invalid',
    connect: false,
    noServer: true,
    agent: agentSubject
      ? new Agent(new NativeCryptoProvider(channel), agentSubject)
      : undefined,
    // Without this the store, having no server, would only ever save edits
    // offline, into a page database nobody keeps: the typing was gone once
    // the page closed.
    commitTransport: db.commitTransport,
  });

  // As the web app does (`App.tsx`): without a listener an error was thrown
  // where nobody caught it, and the person saw nothing.
  registerHandlers(store);
  store.setClientDb(db);
  await db.waitForInit();

  return { store, db };
}

/**
 * What the web app registers at start (`App.tsx`) and the page needs too.
 * Without the create actions, "Document" (and Folder, Table, the native New
 * → Other page) opened the bare property form of a new resource instead of
 * making one and opening its editor.
 */
export function registerEmbedActions(): void {
  registerCustomCreateActions();
  registerCustomDeleteDialogs();
}

/**
 * Makes the drive of `subject` the store's current drive. A table (or any
 * list narrowed by a second constraint, like the rows of its class) asks the
 * host's index, which is kept per drive: with no current drive the page
 * skipped the host, found no server (`noServer`) and listed no rows at all,
 * so a table looked empty. The web app sets it from its stored choice; this
 * page has none, so it follows what it shows.
 */
export async function adoptDriveOf(
  store: Pick<Store, 'getResource' | 'getResourceAncestry' | 'getDrive'> & {
    setDrive(drive: string): void;
  },
  subject: string,
): Promise<void> {
  try {
    const resource = await store.getResource(subject);
    const ancestry = await store.getResourceAncestry(resource);
    const top = ancestry.at(-1);

    if (!top || top === store.getDrive()) return;

    const root = await store.getResource(top);

    if (root.hasClasses(server.classes.drive)) store.setDrive(top);
  } catch {
    // The page still shows the resource; only its lists can come up short.
  }
}

/** More new resources than this in one change are a bulk sync, not a live
 * edit: they are left for the lists that ask for them. */
const MAX_NEW_PER_CHANGE = 64;

/**
 * Brings resources the host changed (renamed in the app's own screen, synced
 * from another device) into the page. `getResource` answers a resource the
 * page already holds from memory, so a change made outside the page never
 * showed. The host's state is merged into the page's copy, so an open
 * document follows live and keeps the edits it has not handed over yet.
 *
 * A resource the page does not hold yet is read too: a list sees a new
 * member only through the store. The first message of a meeting chat starts
 * a new ChatLog page, and the other device never listed it.
 *
 * What the host did not have when the page asked is asked for again on every
 * change: a page opened during a sync reads a table before its row class is
 * there, and the host does not name every change of a large sync.
 */
export function applyHostChanges(
  store: Pick<Store, 'applyIncoming'> & {
    resources: Map<string, { error?: Error }>;
  },
  db: Pick<NativeClientDb, 'getLoroSnapshot'>,
  subjects: string[],
): Promise<void> {
  const unheld = subjects.filter(s => !store.resources.has(s));
  const read =
    unheld.length > MAX_NEW_PER_CHANGE
      ? subjects.filter(s => store.resources.has(s))
      : subjects;
  const missing = [...store.resources].flatMap(([subject, resource]) =>
    isNotFound(resource.error) ? [subject] : [],
  );

  return Promise.all(
    [...new Set([...read, ...missing])].map(subject =>
      db
        .getLoroSnapshot(subject)
        .then(loroBytes => {
          if (loroBytes)
            store.applyIncoming({
              subject,
              loroBytes,
              source: 'peer-sync',
              forceNotify: true,
            });
        })
        .catch(() => undefined),
    ),
  ).then(() => undefined);
}
