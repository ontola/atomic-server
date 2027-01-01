// @wc-ignore-file
import {
  asError,
  AtomicError,
  canonicalizeScheme,
  Client,
  ErrorType,
  isAtomicIdentifier,
  isLoopbackHost,
  isNotFound,
  isTransportError,
  isUnauthorized,
  schemeAlias,
  StoreEvents,
  server,
  toPublicHttpsOrigin,
  withDeadline,
  withinTime,
  type Store,
} from '@tomic/lib';
import {
  publicNodeOrigin,
  serverServesGenesis,
  verifiedDriveOrigin,
  type DriveConnectionStore,
} from '../discoverHomeServer';
import { agreeToDriveServer, isKnownServer } from '../agreeToDriveServer';
import { getLocalServerOrigin } from '../tauri';
import { serverURLStorage } from '../serverURLStorage';
import { getManagedApiBase, hasManagedApi } from './api';
import {
  getManagedEnrollments,
  type ManagedEnrollmentSummary,
} from './enrollmentApi';
import { mergeDriveCopy } from './mergeDriveCopy';
import {
  getManagedAccount,
  onManagedLogout,
  onManagedSessionChanged,
} from './session';

// The picker already asks for these. Keep the answer in this session only,
// scoped to the agent and the account service that supplied it.
const routers = new WeakMap<
  DriveConnectionStore,
  ReturnType<typeof desktopRouter>
>();
const FRESH_MS = 30_000;
// A failed account read is not asked again for every drive in a list.
const FAILED_READ_MS = 5_000;
// A plain HTTP request has no time limit of its own.
const HOLDER_DEADLINE_MS = 10_000;
const ACCOUNT_DEADLINE_MS = 6_500;
// How often a host or account that did not answer is asked again.
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
// The copy of a drive on this device is merged with its host when the drive
// opens there. Not again for every visit, and a refusal is not asked forever.
const MERGE_AGAIN_MS = 10 * 60_000;
const MERGE_RETRIES_MS = [30_000, 2 * 60_000, 10 * 60_000];

function nodeOrigin(value: unknown, api: string): string | undefined {
  if (typeof value !== 'string') return;

  try {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      return;

    if (isLoopbackHost(url.hostname)) {
      if (!isLoopbackHost(new URL(api).hostname)) return;
    } else {
      const origin = toPublicHttpsOrigin(value);

      return origin && publicNodeOrigin(origin);
    }

    if (url.protocol === 'https:' || url.protocol === 'http:')
      return url.origin;
  } catch {
    // A malformed placement cannot be used as the session's server.
  }
}

// A team member need not own the subscription. The public directory only
// returns an origin; the node authenticates reads with the current agent.
// The web sign-in uses it too (`reconcile.ts`).
export async function sharedHost(api: string, drive: string) {
  return (await directoryHost(api, drive))?.origin;
}

/** The directory's answer: undefined when it has no host for the drive, and an
 * entry without `origin` when it has one that cannot be used from here. */
export async function directoryHost(
  api: string,
  drive: string,
): Promise<{ origin?: string } | undefined> {
  const signal = AbortSignal.timeout(1800);

  for (const id of [drive, schemeAlias(drive)]) {
    if (!id) break;
    const url = new URL(api + '/drives/host');
    url.searchParams.set('drive', id);
    const response = await fetch(url, {
      credentials: 'omit',
      redirect: 'error',
      signal,
    });
    if (response.status === 204) continue;
    if (!response.ok) throw new Error('Could not look up the drive’s host.');

    return { origin: nodeOrigin((await response.json()).http_origin, api) };
  }
}

const DRIVE_SERVERS_KEY = 'desktopDriveServers';
const DRIVE_HOSTS_KEY = 'desktopDriveHosts';

function readRecord<T>(storageKey: string): Record<string, T> {
  try {
    return JSON.parse(localStorage.getItem(storageKey) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

function writeRecord(storageKey: string, record: Record<string, unknown>) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(record));
  } catch {
    // The drive then opens through the usual routing after a restart.
  }
}

const savedDriveServers = () => readRecord<string>(DRIVE_SERVERS_KEY);

/** Where a drive is hosted, and who said so: the account's own list, the public
 *  directory, or the drive's genesis. The account cannot end the last one. */
type DriveHost = { origin: string; by: 'placement' | 'directory' | 'genesis' };

/** The hosts found for `agent` with the account service at `api`, by drive. */
const savedHosts = (scope: string) =>
  readRecord<Record<string, DriveHost>>(DRIVE_HOSTS_KEY)[scope] ?? {};

function saveHosts(scope: string, hosts: Record<string, DriveHost>) {
  const { [scope]: _previous, ...others } =
    readRecord<Record<string, DriveHost>>(DRIVE_HOSTS_KEY);
  writeRecord(
    DRIVE_HOSTS_KEY,
    Object.keys(hosts).length ? { ...others, [scope]: hosts } : others,
  );
}

/** The person put this drive on `origin` when they made it. Without `origin`
 *  the usual routing applies to it again. */
function saveDriveServer(drive: string, origin?: string) {
  const servers = savedDriveServers();
  const key = canonicalizeScheme(drive);
  if (servers[key] === origin) return;
  if (origin) servers[key] = origin;
  else delete servers[key];
  writeRecord(DRIVE_SERVERS_KEY, servers);
}

/** The server gave no answer about the drive, as opposed to not having it. */
const isSilence = (error?: Error) =>
  !!error && !isNotFound(error) && !isUnauthorized(error);

/** What `origin` itself answers about the drive: nothing when this person can
 * read it there, else why not. Never a copy in the store, which may have come
 * from another server. */
export const rootErrorAt = (
  store: Pick<Store, 'fetchResourceFromServer'>,
  origin: string,
  drive: string,
): Promise<Error | undefined> =>
  withinTime(
    store.fetchResourceFromServer(drive, {
      drive,
      trustedServer: origin,
      noWebSocket: true,
      transient: true,
    }),
    HOLDER_DEADLINE_MS,
  ).then(root => root.error, asError);

type AskOptions = NonNullable<Parameters<typeof agreeToDriveServer>[2]>;

type Route = {
  drive: string;
  origin?: string;
  /** Who named `origin`, when that is known. */
  by?: DriveHost['by'];
  pending?: Promise<void>;
  signingIn?: boolean;
  /** Its host can still turn up, also after `pending`. */
  looking?: boolean;
  missingPage?: { subject: string; error: Error };
};

export interface DesktopServers {
  /** This app's own node, and the hosts it already knows. */
  known: string[];
  /** The hosts of the drives in the account. Empty when it can't be read. */
  account: Promise<string[]>;
  /** Where `drive` is known to be, was made, or was last found to be hosted.
   * Undefined when nothing says so. */
  hostOf(drive: string): string | undefined;
  /** `origin` has `drive`: keep it there from now on, for reads and edits.
   * False, and nothing changes, when it belongs elsewhere or may do so. */
  place(drive: string, origin: string): Promise<boolean>;
}

function desktopRouter(store: Store) {
  let placements:
    | {
        agent: string;
        api: string;
        at: number;
        servers: ManagedEnrollmentSummary[];
      }
    | undefined;
  let active: Route | undefined;
  // A reset makes answers that were asked for before it worthless.
  let session = 0;
  const shared = new Map<string, { origin: string; at: number }>();
  const located = new Map<
    string,
    { server: string; known?: string; at: number }
  >();
  const locating = new Map<string, Promise<string>>();
  // Drives whose copy here was merged with their host, or is about to be.
  const merged = new Map<string, { origin: string; at: number }>();
  let accountRead:
    | { scope: string; at: number; servers: ReturnType<typeof readPlacements> }
    | undefined;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(fn => fn());

  function home() {
    return serverURLStorage.chosenOverEmbeddedNode() ?? getLocalServerOrigin();
  }

  function placement(list: ManagedEnrollmentSummary[], key: string) {
    return list.find(
      e =>
        typeof e?.drive_subject === 'string' &&
        canonicalizeScheme(e.drive_subject) === key,
    );
  }

  function host(e: ManagedEnrollmentSummary, api: string) {
    return (e.status === 'Active' || e.status === 'Error') &&
      e.resource_count !== 0
      ? nodeOrigin(e.http_origin, api)
      : undefined;
  }

  const currentApi = () => (hasManagedApi() ? getManagedApiBase() : '');

  const hostScope = () =>
    JSON.stringify([
      canonicalizeScheme(store.getAgent()?.subject ?? ''),
      currentApi(),
    ]);

  /** This app's own node, where drives were made, and the hosts that the
   * account service named. Not one that only the genesis of a drive names. */
  function trustedHosts(): string[] {
    const saved = Object.values(savedHosts(hostScope())).flatMap(
      ({ origin, by }) =>
        by !== 'genesis' && nodeOrigin(origin, currentApi()) === origin
          ? [origin]
          : [],
    );

    return [
      ...new Set([home(), ...Object.values(savedDriveServers()), ...saved]),
    ];
  }

  const isKnown = (origin: string) =>
    isKnownServer(origin) || trustedHosts().includes(origin);

  /** Where `key` was found before, also when nobody agreed to that server. */
  function foundHost(key: string): DriveHost | undefined {
    const saved = savedHosts(hostScope())[key];

    return saved && nodeOrigin(saved.origin, currentApi()) === saved.origin
      ? saved
      : undefined;
  }

  function savedHost(key: string): DriveHost | undefined {
    const saved = foundHost(key);

    return saved && (saved.by !== 'genesis' || isKnown(saved.origin))
      ? saved
      : undefined;
  }

  function saveHost(key: string, found?: DriveHost) {
    const { [key]: _previous, ...hosts } = savedHosts(hostScope());
    saveHosts(hostScope(), found ? { ...hosts, [key]: found } : hosts);
  }

  /** The account's own list, for this session and the next start. */
  function learn(
    agent: string,
    api: string,
    servers: ManagedEnrollmentSummary[],
  ) {
    placements = { agent, api, at: Date.now(), servers };
    const hosts = { ...savedHosts(hostScope()) };

    for (const e of servers) {
      if (typeof e?.drive_subject !== 'string') continue;
      const key = canonicalizeScheme(e.drive_subject);
      const origin = host(e, api);
      if (origin) hosts[key] = { origin, by: 'placement' };
      else delete hosts[key];
    }

    saveHosts(hostScope(), hosts);
  }

  /** The account's list, when it was read moments ago. */
  function freshPlacements(agent: string, api: string) {
    return placements?.agent === agent &&
      placements.api === api &&
      Date.now() - placements.at < FRESH_MS
      ? placements.servers
      : undefined;
  }

  const isActive = (key: string) =>
    !!active?.drive && canonicalizeScheme(active.drive) === key;

  const isPrivate = (key: string) => {
    const personal = store.getAgent()?.privateDrive;

    return !!personal && canonicalizeScheme(personal) === key;
  };

  // The timer remains available when the user visits another drive. Its
  // private log must stay on the personal node, even during a socket switch.
  // My tasks edits tasks of any drive: those go to the server the store
  // remembers for it, without switching the session.
  function serverForDrive(drive: string, remembered?: string) {
    const agent = store.getAgent();
    if (!agent) return;
    const key = canonicalizeScheme(drive);
    if (isActive(key)) return;
    const chosen = serverURLStorage.chosenOverEmbeddedNode();

    // The store is on the chosen server, except while a drive that was made
    // on another one is open. An edit that waits for an earlier server still
    // belongs there: choosing another one does not move it.
    if (chosen)
      return (
        savedDriveServers()[key] ??
        (store.getServerUrl() === chosen
          ? undefined
          : (store.outbox.queuedServer(key) ?? chosen))
      );

    if (!isPrivate(key)) return remembered;

    const api = currentApi();
    const personal =
      placements?.agent === agent.subject && placements?.api === api
        ? placement(placements.servers, key)
        : undefined;

    return (
      (personal ? host(personal, api) : shared.get(key)?.origin) ??
      store.outbox.queuedServer(key) ??
      home()
    );
  }

  /** Empty when signed out. Rejects when the account could not be read. */
  async function readPlacements(agent: string, api: string) {
    if (!(await getManagedAccount())) return [];
    const asked = session;
    const servers = await getManagedEnrollments(true);
    if (
      asked === session &&
      store.getAgent()?.subject === agent &&
      getManagedApiBase() === api
    )
      learn(agent, api, servers);

    return servers;
  }

  /** The drives the account hosts, and the API that says so. One read answers
   * a whole list of drives. Rejects when the account could not be read. */
  async function accountPlacements() {
    const agent = store.getAgent()?.subject;
    const api = currentApi();
    if (!agent || !api) return { api, servers: [] };

    const fresh = freshPlacements(agent, api);
    if (fresh) return { api, servers: fresh };

    const scope = JSON.stringify([agent, api]);

    if (
      accountRead?.scope !== scope ||
      Date.now() - accountRead.at >= FAILED_READ_MS
    ) {
      const servers = withinTime(
        readPlacements(agent, api),
        ACCOUNT_DEADLINE_MS,
      );
      const read = { scope, at: Infinity, servers };
      accountRead = read;

      const settled = () => {
        read.at = Date.now();
      };

      servers.then(settled, settled);
    }

    return { api, servers: await accountRead.servers };
  }

  /** Where the account keeps `key`, if it does. */
  async function enrolledHost(key: string) {
    const { api, servers } = await accountPlacements();
    const owned = placement(servers, key);

    return owned && host(owned, api);
  }

  /** The servers `locate` can end up at, for what is in no list of drives. */
  function trustedServers(): DesktopServers {
    const chosen = serverURLStorage.chosenOverEmbeddedNode();
    // Nothing else is asked then, not even the account.
    if (chosen)
      return {
        known: [chosen],
        account: Promise.resolve([]),
        hostOf,
        place,
      };

    return {
      known: trustedHosts(),
      account: accountPlacements().then(
        read => [
          ...new Set(read.servers.flatMap(e => host(e, read.api) ?? [])),
        ],
        () => [],
      ),
      hostOf,
      place,
    };
  }

  function hostOf(drive: string): string | undefined {
    const key = canonicalizeScheme(drive);

    return (
      store.getKnownDriveServer(drive) ??
      savedDriveServers()[key] ??
      (serverURLStorage.chosenOverEmbeddedNode()
        ? undefined
        : savedHost(key)?.origin)
    );
  }

  async function place(drive: string, origin: string): Promise<boolean> {
    const elsewhere = () => (hostOf(drive) ?? origin) !== origin;
    if (store.isUnhostedDrive(drive) || elsewhere()) return false;
    const key = canonicalizeScheme(drive);
    const named =
      store.getKnownDriveServer(drive) ??
      savedDriveServers()[key] ??
      // The public record of a drive can still name a former host.
      (savedHost(key)?.by === 'genesis' ? undefined : savedHost(key));

    if (!named && origin !== home()) {
      const asked = session;
      // `origin` can have an old copy of a drive that is on this device. No
      // answer is no reason to move it either: a later look asks again.
      if ((await copyHere(drive)) !== false) return false;
      if (asked !== session || elsewhere()) return false;
    }

    store.setDriveServer(drive, origin);

    return true;
  }

  /** Whether this device's own node has the drive. Undefined when the node
   * gives no answer, such as while it is still starting. */
  async function copyHere(drive: string): Promise<boolean | undefined> {
    const error = await rootErrorAt(store, home(), drive);

    return isSilence(error) ? undefined : !error;
  }

  /** The server lately seen to hold the drive, unless its route changed. */
  function recent(drive: string, key: string) {
    const hit = located.get(key);
    if (!hit || Date.now() - hit.at >= FRESH_MS) return;
    if (hit.known !== store.getKnownDriveServer(drive)) return;

    // Found while it was open, which remembers no server. Edits need one now.
    if (
      !hit.known &&
      !isActive(key) &&
      !isPrivate(key) &&
      !store.isUnhostedDrive(drive) &&
      !serverURLStorage.chosenOverEmbeddedNode()
    )
      return;

    return hit.server;
  }

  /** `sure` is false when the account could not say whether it hosts the
   * drive: the copy found may be an old one, so nothing is remembered. */
  async function findHolder(
    drive: string,
    key: string,
  ): Promise<{ holder: string; sure: boolean }> {
    const agent = store.getAgent();
    // The open drive has a search of its own. Don't race it.
    if (isActive(key)) await active?.pending;
    const answered = recent(drive, key);
    if (answered) return { holder: answered, sure: true };
    const chosen = serverURLStorage.chosenOverEmbeddedNode();
    const known = store.getKnownDriveServer(drive) ?? savedDriveServers()[key];
    const asked = new Map<string, Error | undefined>();

    const holds = async (origin: string | undefined) => {
      if (!origin) return false;

      if (!asked.has(origin)) {
        asked.set(origin, await rootErrorAt(store, origin, drive));
      }

      return !asked.get(origin);
    };

    let enrolled: string | undefined;
    let sure = true;
    // The embedded node can hold an older copy of a hosted drive: the account
    // goes first. Edits of the open drive go where it was opened.
    const askFirst = isActive(key) || known !== home();
    let found = askFirst && (await holds(known)) ? known : undefined;

    if (!found) {
      if (!chosen)
        enrolled = await enrolledHost(key).catch(() => {
          sure = false;

          return undefined;
        });

      for (const origin of [enrolled, home(), store.getServerUrl()]) {
        if (await holds(origin)) {
          found = origin;
          break;
        }
      }
    }

    const silent = (origin?: string) => {
      const error = origin && asked.get(origin);

      return error && isSilence(error) ? error : undefined;
    };

    if (!found) {
      // The directory of shared drives is not asked. That is for the one
      // drive someone opens: asking it here would hand it the saved list.
      const refused = [known, enrolled]
        .map(origin => origin && asked.get(origin))
        .find(error => error && isUnauthorized(error));

      throw (
        silent(enrolled) ??
        silent(known) ??
        refused ??
        silent(home()) ??
        new AtomicError(
          `DID Resource ${drive} not found locally`,
          ErrorType.NotFound,
        )
      );
    }

    // Opening a drive and the personal drive have routes of their own.
    if (
      sure &&
      !chosen &&
      agent === store.getAgent() &&
      !isActive(key) &&
      !isPrivate(key) &&
      !store.isUnhostedDrive(drive)
    ) {
      // Edits follow the account's placement, also while that host is down:
      // they wait for it. Without one, a drive whose server was unknown gets
      // the one that holds it, and a server it already has stays. A copy
      // elsewhere is no reason to send its edits there.
      const placed =
        enrolled && (found === enrolled || silent(enrolled))
          ? enrolled
          : undefined;
      const destination = placed ?? known ?? found;
      store.setDriveServer(drive, destination);

      // Opening it goes there at once, instead of taking the copy of its root
      // in the store for a drive on this device. Not to a server that is down.
      if (destination === found && destination !== home())
        shared.set(key, { origin: destination, at: Date.now() });
    }

    return { holder: found, sure };
  }

  /** The first server that holds the drive, of those this app already trusts:
   * the drive's own, the host its account names, the embedded node, the
   * connected server. Rejects when none does, with why. */
  function locate(drive: string): Promise<string> {
    const key = canonicalizeScheme(drive);
    const hit = recent(drive, key);
    if (hit) return Promise.resolve(hit);
    const pending = locating.get(key);
    if (pending) return pending;

    const search = findHolder(drive, key)
      .then(({ holder, sure }) => {
        if (sure && locating.get(key) === search)
          located.set(key, {
            server: holder,
            known: store.getKnownDriveServer(drive),
            at: Date.now(),
          });

        return holder;
      })
      .finally(() => {
        if (locating.get(key) === search) locating.delete(key);
      });
    locating.set(key, search);

    return search;
  }

  /** Whether the app shows `drive` from the node on this computer. False when
   * that is not certain: the node can hold an old copy of a drive that is on
   * another server. */
  async function isOnThisComputer(drive: string): Promise<boolean> {
    const here = getLocalServerOrigin();
    if (store.isUnhostedDrive(drive)) return false;
    if (/^https?:/.test(drive) && new URL(drive).origin !== here) return false;
    const key = canonicalizeScheme(drive);
    if (isActive(key)) await active?.pending;
    // What the page reads is what a script may read.
    if (new URL(store.getServerUrl(drive)).origin !== here) return false;
    if (isActive(key)) return true;

    // Where it opened last time, or was made. Lists do not look at that.
    const elsewhere = savedDriveServers()[key] ?? savedHost(key)?.origin;
    if (elsewhere && elsewhere !== here) return false;
    await locate(drive).catch(() => undefined);

    // Only a sure answer is kept.
    return (
      recent(drive, key) === here &&
      new URL(store.getServerUrl(drive)).origin === here
    );
  }

  function forgetSession() {
    session++;
    placements = undefined;
    accountRead = undefined;
    located.clear();
    locating.clear();
    shared.clear();
    merged.clear();
  }

  /** Another account session answers for the drives now. The open drive stays
   * open, so look for its host again instead of leaving it on this device. */
  function sessionChanged() {
    const drive = active?.drive;
    if (!drive || (active?.signingIn && active.pending)) return reset();
    forgetSession();
    active = undefined;
    select(drive);
    notify();
  }

  function loggedOut() {
    saveHosts(hostScope(), {});
    reset();
  }

  function reset() {
    forgetSession();
    if (active?.origin && store.getServerUrl() === active.origin)
      store.setServerUrl(home());
    active = undefined;
    notify();
  }

  /** The server that only the public record of `drive` names, once this device
   * knows it or the person agrees to it. `wanted` is asked again after every
   * wait. */
  async function recordedHost(
    drive: string,
    agent: string,
    wanted: () => boolean,
    options?: AskOptions,
  ): Promise<string | undefined> {
    let found = await verifiedDriveOrigin(drive, home()).catch(() => undefined);
    // The one of last time still counts when the record gives no answer now.
    const before = found
      ? undefined
      : foundHost(canonicalizeScheme(drive))?.origin;
    if (before && (await serverServesGenesis(before, drive, 1800)))
      found = before;
    if (!found || !wanted()) return;

    if (!isKnown(found)) {
      const current = store.getServerUrl();
      const agreed = await agreeToDriveServer(
        store,
        { drive, agent, current, found, signingIn: !!options },
        options,
      );
      if (agreed === 'no' || !wanted()) return;
      // Asked once, also when it does not answer now.
      serverURLStorage.addKnownServer(found);
    }

    return found;
  }

  function select(drive: string, signingIn = false) {
    const previous = active;
    if (!signingIn && previous?.drive === drive) return;
    const route: Route = { drive, signingIn };
    active = route;
    if (drive && Client.isBareHttpOrigin(drive)) return;
    const agent = store.getAgent();
    const chosen = serverURLStorage.chosenOverEmbeddedNode();
    const madeOn = drive && savedDriveServers()[canonicalizeScheme(drive)];

    if (madeOn && agent?.subject) {
      route.origin = madeOn;
      store.setDriveServer(drive, madeOn);
      if (store.getServerUrl() !== madeOn) store.setServerUrl(madeOn);

      return;
    }

    const local = () => {
      if (
        store.getServerUrl() !== home() &&
        (previous?.origin || isAtomicIdentifier(drive))
      )
        store.setServerUrl(home());
    };

    if (
      !drive ||
      !isAtomicIdentifier(drive) ||
      !agent?.subject ||
      chosen ||
      store.isUnhostedDrive(drive)
    ) {
      local();

      return;
    }

    const api = currentApi();
    const agentSubject = agent.subject;
    const key = canonicalizeScheme(drive);
    const remembered = shared.get(key);

    const cachedDrive = () => {
      const root = store.resources.get(store.normalizeSubject(drive));

      return !!root?.isReady() && root.hasClasses(server.classes.drive);
    };

    const current = () =>
      active === route &&
      store.getAgent() === agent &&
      !store.isUnhostedDrive(drive) &&
      !savedDriveServers()[key] &&
      (!api || getManagedApiBase() === api) &&
      !serverURLStorage.chosenOverEmbeddedNode();

    const connect = (origin: string, by?: DriveHost['by']) => {
      if (!current()) return;
      shared.set(key, { origin, at: Date.now() });
      route.origin = origin;
      route.by = by;
      store.setDriveServer(drive, origin);
      if (store.getServerUrl() !== origin) store.setServerUrl(origin);

      // The visible page may already have a definitive 404 from the
      // embedded node. Reconnecting only retries transport failures.
      const page = route.missingPage;

      if (
        page &&
        store.getDrive() === drive &&
        !store.isDestroyed(page.subject) &&
        store.resources.get(store.normalizeSubject(page.subject))?.error ===
          page.error
      ) {
        void store
          .fetchResourceFromServer(page.subject, {
            drive,
            noWebSocket: true,
            setLoading: true,
          })
          .catch(() => undefined);
      }

      // Bypass a cached local miss and any in-flight request against the
      // previous node. HTTP works while the live socket is still connecting.
      const setLoading = !cachedDrive();

      return store
        .fetchResourceFromServer(drive, { noWebSocket: true, setLoading })
        .then(
          root => {
            // It has the drive, so My tasks need not ask that again. A root
            // that was here before may be another server's.
            if (!setLoading || !root.isReady() || root.error || !current())
              return;
            located.set(key, {
              server: origin,
              known: store.getKnownDriveServer(drive),
              at: Date.now(),
            });
            // Only the account's own list may move a personal drive (`learn`).
            if (
              by &&
              by !== 'placement' &&
              !isPrivate(key) &&
              nodeOrigin(origin, api) === origin
            )
              saveHost(key, { origin, by });
          },
          () => undefined,
        );
    };

    /** The window left the copy on this device for the host. Edits made on
     * that copy were accepted here and are in no queue any more, so without
     * this they would be on this device only, and out of sight. */
    async function mergeCopy() {
      const origin = route.origin;
      if (!agent || !origin || !current() || origin === home()) return;
      // Any host may name itself for a drive, so only one that the account
      // service names gets the copy. A personal drive only goes to the host
      // in the person's own list.
      const own = savedHost(key);
      const by = own?.origin === origin ? own.by : route.by;
      if (by !== 'placement' && by !== 'directory') return;

      if (by === 'directory') {
        const personal = await agent
          .privateDriveSubject()
          .catch(() => undefined);
        if (!personal || canonicalizeScheme(personal) === key || !current())
          return;
      }

      const last = merged.get(key);
      if (last?.origin === origin && Date.now() - last.at < MERGE_AGAIN_MS)
        return;
      const merge = { origin, at: Date.now() };
      merged.set(key, merge);

      for (const wait of [...MERGE_RETRIES_MS, undefined]) {
        try {
          // An open server takes in a drive that it does not have.
          const error = await rootErrorAt(store, origin, drive);
          if (error) throw error;
          // Another agent or account session, or back on the copy.
          if (merged.get(key) !== merge) return;
          await mergeDriveCopy(drive, origin, agent);

          return;
        } catch (error) {
          console.warn(
            `Could not merge the copy of ${drive} on this device with ${origin}`,
            error,
          );
        }

        if (wait === undefined) break;
        await new Promise(resolve => setTimeout(resolve, wait));
        if (!current() || route.origin !== origin || merged.get(key) !== merge)
          break;
      }

      // The next time the drive opens there it is tried again.
      if (merged.get(key) === merge) merged.delete(key);
    }

    const cached = freshPlacements(agentSubject, api);
    const known = cached && placement(cached, key);
    const origin = known
      ? host(known, api)
      : remembered && Date.now() - remembered.at < FRESH_MS
        ? remembered.origin
        : undefined;

    if (origin) {
      const read = connect(origin);
      if (signingIn && read)
        route.pending = read.finally(() => {
          route.pending = undefined;
          if (active === route) notify();
        });
      void read?.then(mergeCopy);

      return;
    }

    const rootError = (at: string) => rootErrorAt(store, at, drive);

    const goHome = () => {
      shared.delete(key);
      merged.delete(key);
      route.origin = undefined;
      if (store.getKnownDriveServer(drive)) store.setDriveServer(drive, home());
      if (store.getServerUrl() !== home()) store.setServerUrl(home());
      notify();
      if (!cachedDrive())
        void store
          .fetchResourceFromServer(drive, {
            noWebSocket: true,
            setLoading: true,
          })
          .catch(() => undefined);
    };

    /** Back to the host of last time, without waiting for the account. The
     * edits of the drive only go there once it answers. */
    async function resume(saved: DriveHost) {
      // Nobody but the drive's public record named this one. A server stays in
      // there after it stopped hosting the drive, with a copy that gets old.
      if (saved.by === 'genesis') {
        const here = await copyHere(drive);
        if (!current()) return;

        if (here) {
          saveHost(key);
          goHome();

          return;
        }
      }

      route.origin = saved.origin;
      if (store.getServerUrl() !== saved.origin)
        store.setServerUrl(saved.origin);
      const error = await rootError(saved.origin);
      if (!current()) return;
      if (!error || isUnauthorized(error)) return connect(saved.origin);
      if (isNotFound(error)) saveHost(key);
      goHome();
    }

    // The account could not be read, which says nothing about the drive.
    let unread = false;

    /** Keeps asking while the drive is open, until the account has answered
     * and the drive is on its host. `first` is a search already under way. */
    async function follow(first?: ReturnType<typeof discover>) {
      route.looking = true;
      let search = first;

      for (
        let wait = RETRY_MS;
        current();
        wait = Math.min(wait * 2, MAX_RETRY_MS)
      ) {
        const found = await (search ?? discover()).catch(() => undefined);
        search = undefined;
        if (!current()) return;
        let silent = false;

        if (found === null) {
          saveHost(key);
          if (route.origin) goHome();
        } else if (found && found.origin !== route.origin) {
          // It may be the host that did not answer before: look first.
          const error = await rootError(found.origin);
          if (!current()) return;
          silent = isSilence(error);
          if (isNotFound(error)) saveHost(key);
          else if (!silent) await connect(found.origin, found.by);
        }

        if (!unread && !silent) break;
        await new Promise(resolve => setTimeout(resolve, wait));
      }

      route.looking = false;
      // Only now that the account had its say: it may name another host than
      // the one of last time, or none.
      void mergeCopy();
    }

    const settle = (search: Promise<void>, then?: () => Promise<void>) => {
      route.pending = search.finally(() => {
        route.pending = undefined;
        if (active === route) notify();
      });
      if (then) void route.pending.then(then);
      notify();
    };

    const saved = signingIn ? undefined : savedHost(key);

    if (saved) {
      route.looking = true;
      settle(resume(saved), follow);

      return;
    }

    local();
    merged.delete(key);
    // A cached root from a previous cloud visit says nothing about whether
    // this device has the drive. Re-resolve expired routes before using it.
    const availableLocally = () => !remembered && cachedDrive();
    if (known || (availableLocally() && cached)) return;

    // A personal drive can have an old public replica even when this
    // device holds the current Vault copy. Start the signed embedded read
    // alongside the enrollment check. Do not wait for a socket handshake
    // or treat a loading handle in the store as evidence of a local miss.
    async function personalHomeMissing() {
      const root = store.resources.get(store.normalizeSubject(drive));
      const fetchHome = () =>
        store.fetchResourceFromServer(drive, {
          noWebSocket: true,
          setLoading: true,
        });
      let result = await (root ? store.getResource(drive) : fetchHome());

      // The WebView and embedded node start concurrently. Retry a cold
      // listener once it comes up, only while this route is still current.
      if (
        isTransportError(result.error) &&
        current() &&
        (await store.waitForServerConnected(3000)) &&
        current() &&
        store.getServerUrl() === home() &&
        !cachedDrive()
      ) {
        result = await fetchHome();
      }

      return isNotFound(result.error);
    }

    let missingHome: Promise<boolean> | undefined;

    /** The drive's host. Null when the account says that it has none,
     * undefined when nothing was found. */
    async function discover(): Promise<DriveHost | null | undefined> {
      const last = signingIn ? undefined : savedHost(key);
      if (!last && !remembered && isPrivate(key))
        missingHome ??= personalHomeMissing().catch(() => false);

      unread = false;

      const unreadable = () => {
        unread = true;
      };

      const fresh = freshPlacements(agentSubject, api);
      const account =
        api && (fresh || (await getManagedAccount().catch(unreadable)));
      if (!current()) return;

      if (account) {
        const servers =
          fresh ?? (await getManagedEnrollments(true).catch(unreadable));
        if (!current()) return;

        if (servers) {
          if (!fresh) learn(agentSubject, api, servers);
          const owned = placement(servers, key);
          const placed = owned && host(owned, api);
          if (owned) return placed ? { origin: placed, by: 'placement' } : null;
        }
      }

      if (last) {
        if (last.by === 'genesis') {
          const here = await copyHere(drive);
          if (here === undefined) unread = true;

          return here ? null : last;
        }

        if (!account || unread) return last;
        // The account hosted it and no longer lists it. Another member may.
        if (isPrivate(key)) return null;

        try {
          const moved = await sharedHost(api, drive);

          return moved ? { origin: moved, by: 'directory' } : null;
        } catch {
          unread = true;

          return last;
        }
      }

      // Never publish the saved-drive list to a resolver. Only a missing
      // selected drive needs discovery. A local drive can open offline.
      if (missingHome && !(await missingHome)) return;
      if (!current() || availableLocally()) return;

      // On explicit sign-in the configured service can locate this drive
      // even if the device has not acquired an account session yet. The
      // directory is public. Reads on the returned node are still signed.
      if (account || (signingIn && api)) {
        const memberHost = await sharedHost(api, drive).catch(() => undefined);
        if (memberHost && !availableLocally())
          return { origin: memberHost, by: 'directory' };
      }

      // Before Vault recovery, only a managed Cloud Server placement
      // should take priority. A public replica may be older than the backup.
      if (signingIn) return;

      // The copy on this device goes before that of a server which only the
      // drive's public record names. The page may not have read it yet.
      const here = await copyHere(drive);
      if (here === undefined) unread = true;
      if (here !== false || !current() || availableLocally()) return;

      const named = await recordedHost(
        drive,
        agentSubject,
        () => current() && !availableLocally(),
      );

      return named ? { origin: named, by: 'genesis' } : undefined;
    }

    // The page only waits this long. `follow` takes an answer that is later.
    const search = discover();
    route.looking = !signingIn;
    settle(
      withDeadline(search, ACCOUNT_DEADLINE_MS, undefined).then(found =>
        found ? connect(found.origin, found.by) : undefined,
      ),
      signingIn ? mergeCopy : () => follow(search),
    );
  }

  /** Whether this app picks the server of `drive` itself. */
  const routesOwn = (drive: string) =>
    !serverURLStorage.chosenOverEmbeddedNode() &&
    isAtomicIdentifier(drive) &&
    !store.isUnhostedDrive(drive) &&
    !!store.getAgent()?.subject;

  async function openForSignIn(drive: string): Promise<boolean> {
    select(drive, true);
    const route = active;
    if (!route || route.drive !== drive) return false;
    await route.pending;
    // A miss must not suppress normal discovery on a later drive switch.
    if (active !== route) return false;

    if (!route.origin) {
      active = undefined;
      notify();

      return false;
    }

    return true;
  }

  return {
    select,
    lookAgain(drive: string) {
      if (active?.drive !== drive) return;
      active = undefined;
      select(drive);
    },
    locate,
    isOnThisComputer,
    trustedServers,
    serverForDrive,
    /** The drives that are on a server, for as far as known. Not on the word of
     * the drive's own public record, which can name a former host. */
    onServers(): string[] {
      const here = getLocalServerOrigin();
      const servers = Object.entries(savedDriveServers()).filter(
        ([, origin]) => origin !== here,
      );
      const hosts = Object.entries(savedHosts(hostScope())).filter(
        ([, { by }]) => by !== 'genesis',
      );

      return [...new Set([...servers, ...hosts].map(([drive]) => drive))]
        .filter(drive => !store.isDriveRefusedByServer(drive))
        .sort();
    },
    /** Only a drive away from this app's usual server needs remembering. */
    rememberServer(drive: string, origin: string) {
      saveDriveServer(drive, origin === home() ? undefined : origin);
      saveHost(canonicalizeScheme(drive));
    },
    async connectForSignIn(drive: string) {
      return hasManagedApi() && routesOwn(drive) && openForSignIn(drive);
    },
    async connectToRecorded(drive: string, options: AskOptions) {
      const agent = store.getAgent();
      if (!agent?.subject || !routesOwn(drive)) return false;
      const key = canonicalizeScheme(drive);
      // The account has the last word about a drive in its own list.
      const listed = freshPlacements(agent.subject, currentApi());
      if (listed && placement(listed, key)) return false;

      const wanted = () =>
        !options.signal?.aborted &&
        store.getAgent() === agent &&
        routesOwn(drive);
      if ((await copyHere(drive)) !== false || !wanted()) return false;
      const origin = await recordedHost(drive, agent.subject, wanted, options);
      if (!origin) return false;
      shared.set(key, { origin, at: Date.now() });

      return openForSignIn(drive);
    },
    reset,
    sessionChanged,
    loggedOut,
    route: (drive: string) => (active?.drive === drive ? active : undefined),
    subscribe(fn: () => void) {
      listeners.add(fn);

      return () => {
        listeners.delete(fn);
      };
    },
    remember(agent: string, servers: ManagedEnrollmentSummary[]) {
      const api = getManagedApiBase();
      learn(agent, api, servers);

      // The account hosts it now, so where it was made no longer counts.
      for (const e of servers)
        if (typeof e?.drive_subject === 'string' && host(e, api))
          saveDriveServer(e.drive_subject);
    },
  };
}

export function rememberDesktopHosting(
  store: Store,
  agent: string | undefined,
  servers: ManagedEnrollmentSummary[],
) {
  if (agent && agent === store.getAgent()?.subject)
    routers.get(store)?.remember(agent, servers);
}

/** Keep opening a new drive on the server it was made on, also after a restart.
 * A no-op outside the desktop app. */
export function rememberDesktopDriveServer(
  store: Store,
  drive: string,
  origin: string,
) {
  routers.get(store)?.rememberServer(drive, origin);
}

/** Set the temporary destination before React builds the next drive's queries. */
export function selectDesktopDrive(store: Store, drive: string) {
  routers.get(store)?.select(drive);
}

/** Look once more for the host of the open drive. False outside the desktop
 * app. */
export function lookAgainForDesktopDrive(store: Store, drive: string): boolean {
  const router = routers.get(store);
  router?.lookAgain(drive);

  return !!router;
}

/** Reuse the per-drive route, without writing a global server preference. */
export function connectDesktopHome(store: DriveConnectionStore, drive: string) {
  return routers.get(store)?.connectForSignIn(drive) ?? false;
}

/**
 * For a sign-in on a device without the drive, after the account and Cloud
 * Vault had nothing: open it on the server that its public record names. Asks
 * the person first when this device does not know that server.
 */
export async function connectDesktopRecordedHome(
  store: Store,
  drive: string,
  options: AskOptions,
): Promise<boolean> {
  return (await routers.get(store)?.connectToRecorded(drive, options)) ?? false;
}

export function desktopDriveRoute(store: Store, drive: string) {
  return routers.get(store)?.route(drive);
}

/** Only retry the page still on screen when discovery switches hosts.
 * The drive root has its own retry. A miss from the host itself is final. */
export function watchMissingDesktopPage(
  store: Store,
  drive: string,
  subject: string,
  error: Error,
) {
  const route = desktopDriveRoute(store, drive);
  if (
    !(route?.pending || route?.looking) ||
    route.origin ||
    !isAtomicIdentifier(subject) ||
    canonicalizeScheme(subject) === canonicalizeScheme(drive)
  )
    return;

  const page = { subject, error };
  route.missingPage = page;

  return () => {
    if (route.missingPage === page) route.missingPage = undefined;
  };
}

/** The server whose answer about `drive` counts: one that holds it. A server
 * answers a query about a drive it does not have with an empty list. Undefined
 * outside the desktop app. */
export function locateDesktopDrive(
  store: Store,
  drive: string,
): Promise<string> | undefined {
  return isAtomicIdentifier(drive)
    ? routers.get(store)?.locate(drive)
    : undefined;
}

/** Whether the desktop app shows `drive` from its own node, and that is sure. */
export async function isDriveOnThisComputer(
  store: Store,
  drive: string,
): Promise<boolean> {
  return (await routers.get(store)?.isOnThisComputer(drive)) ?? false;
}

/** The drives of the person that a server has, so that everyone gets them there.
 * Empty outside the desktop app. */
export function drivesOnServers(store: Store): string[] {
  return routers.get(store)?.onServers() ?? [];
}

/** Every server this app trusts with the person's drives. For what no list of
 * drives names, such as the conversations someone else started. Undefined
 * outside the desktop app. */
export function desktopServers(store: Store): DesktopServers | undefined {
  return routers.get(store)?.trustedServers();
}

/** The server of `drive` when that is not the one the desktop app is connected
 * to. Its lists have to be asked there. */
export function otherDesktopServer(
  store: Store,
  drive: string,
): string | undefined {
  if (!routers.has(store) || store.isUnhostedDrive(drive)) return;
  const origin = store.getServerUrl(drive);

  return origin === store.getServerUrl() ? undefined : origin;
}

export function subscribeDesktopDrives(store: Store, listener: () => void) {
  return routers.get(store)?.subscribe(listener) ?? (() => undefined);
}

// A restart can land directly on a team drive. Start the private index on
// the embedded node while resolving the team host, before subscribing to
// either one. Local workspaces never have to wait for the account service.
export async function prepareDesktopDrive(store: Store, drive: string) {
  const agent = store.getAgent();
  if (
    !agent?.subject ||
    !isAtomicIdentifier(drive) ||
    (serverURLStorage.chosenOverEmbeddedNode() &&
      !savedDriveServers()[canonicalizeScheme(drive)])
  )
    return;
  const personal = await agent.privateDriveSubject().catch(() => undefined);
  if (!personal || canonicalizeScheme(personal) === canonicalizeScheme(drive))
    return;

  // These are local-only reads. A later switch must not route them to the
  // team server or delay its first page on the personal index.
  for (const id of [personal, agent.subject]) {
    void store
      .fetchResourceFromServer(id, { noWebSocket: true })
      .catch(() => undefined);
  }

  const local = store.getResource(drive);
  selectDesktopDrive(store, drive);
  const route = desktopDriveRoute(store, drive);
  if (!route?.pending) return;
  const ready = local.then(root =>
    root.isReady() && root.hasClasses(server.classes.drive)
      ? undefined
      : route.pending,
  );
  await withDeadline(Promise.race([ready, route.pending]), 750, undefined);
}

export function installDesktopDriveRouting(store: Store) {
  const router = desktopRouter(store);
  routers.set(store, router);
  store.setDriveServerResolver(router.serverForDrive);
  const cleanup = [
    store.on(StoreEvents.DriveChanged, router.select),
    store.on(StoreEvents.AgentChanged, router.reset),
    onManagedLogout(router.loggedOut),
    onManagedSessionChanged(router.sessionChanged),
  ];

  return () => {
    routers.delete(store);
    store.setDriveServerResolver(undefined);
    cleanup.forEach(stop => stop());
    router.reset();
  };
}
