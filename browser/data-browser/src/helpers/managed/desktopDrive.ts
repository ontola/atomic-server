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
  verifiedDriveOrigin,
  type DriveConnectionStore,
} from '../discoverHomeServer';
import { getLocalServerOrigin } from '../tauri';
import { serverURLStorage } from '../serverURLStorage';
import { getManagedApiBase, hasManagedApi } from './api';
import {
  getManagedEnrollments,
  type ManagedEnrollmentSummary,
} from './enrollmentApi';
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
  try {
    return (await lookUpHost(api, drive))?.origin;
  } catch (e) {
    if (e instanceof HostLookupError) return;

    throw e;
  }
}

/** The directory answered, but not whether a Cloud Server hosts the drive. */
class HostLookupError extends Error {}

/** The Cloud Server that hosts `drive`, without `origin` when the directory
 *  names one we cannot use; `null` when none does. Throws when that cannot be
 *  found out. */
export async function lookUpHost(
  api: string,
  drive: string,
): Promise<{ origin?: string } | null> {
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

    if (!response.ok) {
      throw new HostLookupError(`drives/host: HTTP ${response.status}`);
    }

    return { origin: nodeOrigin((await response.json()).http_origin, api) };
  }

  return null;
}

const DRIVE_SERVERS_KEY = 'desktopDriveServers';

function savedDriveServers(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(DRIVE_SERVERS_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

/** The person put this drive on `origin` when they made it. Without `origin`
 *  the usual routing applies to it again. */
function saveDriveServer(drive: string, origin?: string) {
  const servers = savedDriveServers();
  const key = canonicalizeScheme(drive);
  if (servers[key] === origin) return;
  if (origin) servers[key] = origin;
  else delete servers[key];

  try {
    localStorage.setItem(DRIVE_SERVERS_KEY, JSON.stringify(servers));
  } catch {
    // The drive then opens through the usual routing after a restart.
  }
}

type Route = {
  drive: string;
  origin?: string;
  pending?: Promise<void>;
  missingPage?: { subject: string; error: Error };
};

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
  const shared = new Map<string, { origin: string; at: number }>();
  const located = new Map<
    string,
    { server: string; known?: string; at: number }
  >();
  const locating = new Map<string, Promise<string>>();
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
    // on another one is open.
    if (chosen)
      return (
        savedDriveServers()[key] ??
        (store.getServerUrl() === chosen ? undefined : chosen)
      );

    if (!isPrivate(key)) return remembered;

    const api = hasManagedApi() ? getManagedApiBase() : '';
    const personal =
      placements?.agent === agent.subject && placements?.api === api
        ? placement(placements.servers, key)
        : undefined;

    return (personal ? host(personal, api) : shared.get(key)?.origin) ?? home();
  }

  /** Empty when signed out. Rejects when the account could not be read. */
  async function readPlacements(agent: string, api: string) {
    if (!(await getManagedAccount())) return [];
    const servers = await getManagedEnrollments(true);
    if (store.getAgent()?.subject === agent && getManagedApiBase() === api)
      placements = { agent, api, at: Date.now(), servers };

    return servers;
  }

  /** Where the account keeps `key`, if it does. One read answers a whole list
   * of drives. Rejects when the account could not be read. */
  async function enrolledHost(key: string) {
    const agent = store.getAgent()?.subject;
    const api = hasManagedApi() ? getManagedApiBase() : '';
    if (!agent || !api) return;

    if (
      placements?.agent === agent &&
      placements.api === api &&
      Date.now() - placements.at < FRESH_MS
    ) {
      const known = placement(placements.servers, key);

      return known && host(known, api);
    }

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

    const owned = placement(await accountRead.servers, key);

    return owned && host(owned, api);
  }

  /** Whether `origin` itself has the drive: what it answers now, never a copy
   * in the store, which may have come from another server. */
  async function readRootAt(origin: string, drive: string) {
    const root = await withinTime(
      store.fetchResourceFromServer(drive, {
        drive,
        trustedServer: origin,
        noWebSocket: true,
        transient: true,
      }),
      HOLDER_DEADLINE_MS,
    );
    if (root.error) throw root.error;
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
        const error = await readRootAt(origin, drive).then(
          () => undefined,
          asError,
        );
        asked.set(origin, error);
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

      return error && !isNotFound(error) && !isUnauthorized(error)
        ? error
        : undefined;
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

  function reset() {
    placements = undefined;
    accountRead = undefined;
    located.clear();
    locating.clear();
    shared.clear();
    if (active?.origin && store.getServerUrl() === active.origin)
      store.setServerUrl(home());
    active = undefined;
    notify();
  }

  function select(drive: string, signingIn = false) {
    const previous = active;
    if (!signingIn && previous?.drive === drive) return;
    const route: Route = { drive };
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

    const api = hasManagedApi() ? getManagedApiBase() : '';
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
      (!api || getManagedApiBase() === api) &&
      !serverURLStorage.chosenOverEmbeddedNode();

    const connect = (origin: string) => {
      if (!current()) return;
      shared.set(key, { origin, at: Date.now() });
      route.origin = origin;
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
            if (setLoading && root.isReady() && !root.error && current())
              located.set(key, {
                server: origin,
                known: store.getKnownDriveServer(drive),
                at: Date.now(),
              });
          },
          () => undefined,
        );
    };

    const cached =
      placements?.agent === agent.subject &&
      placements.api === api &&
      Date.now() - placements.at < FRESH_MS
        ? placements.servers
        : undefined;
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

      return;
    }

    local();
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

    const missingHome =
      !remembered &&
      agent.privateDrive &&
      canonicalizeScheme(agent.privateDrive) === key
        ? personalHomeMissing().catch(() => false)
        : undefined;

    async function discover() {
      const account =
        api && (cached || (await getManagedAccount().catch(() => null)));
      if (!current()) return;

      if (account) {
        const servers =
          cached ?? (await getManagedEnrollments(true).catch(() => undefined));
        if (!current()) return;

        if (servers) {
          if (!cached)
            placements = { agent: agentSubject, api, at: Date.now(), servers };
          const owned = placement(servers, key);
          if (owned) return host(owned, api);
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
        if (memberHost && !availableLocally()) return memberHost;
      }

      // Before Vault recovery, only a managed Cloud Server placement
      // should take priority. A public replica may be older than the backup.
      if (signingIn) return;

      // A standalone session without account metadata can reach here in
      // the same tick as setDrive. Give the embedded read the first chance.
      if (!account && !remembered && !missingHome)
        await withDeadline(store.getResource(drive), 500, undefined);
      if (!current() || availableLocally()) return;

      const verified = await verifiedDriveOrigin(drive, home());

      return availableLocally() ? undefined : verified;
    }

    route.pending = withDeadline(discover(), 6500, undefined)
      .then(found => {
        if (!found || !current()) return;

        return connect(found);
      })
      .finally(() => {
        route.pending = undefined;
        if (active === route) notify();
      });
    notify();
  }

  return {
    select,
    locate,
    serverForDrive,
    /** Only a drive away from this app's usual server needs remembering. */
    rememberServer(drive: string, origin: string) {
      saveDriveServer(drive, origin === home() ? undefined : origin);
    },
    async connectForSignIn(drive: string) {
      if (
        !hasManagedApi() ||
        serverURLStorage.chosenOverEmbeddedNode() ||
        !isAtomicIdentifier(drive) ||
        !store.getAgent()?.subject
      )
        return false;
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
    },
    reset,
    route: (drive: string) => (active?.drive === drive ? active : undefined),
    subscribe(fn: () => void) {
      listeners.add(fn);

      return () => {
        listeners.delete(fn);
      };
    },
    remember(agent: string, servers: ManagedEnrollmentSummary[]) {
      const api = getManagedApiBase();
      placements = { agent, api, at: Date.now(), servers };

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

/** Reuse the per-drive route, without writing a global server preference. */
export function connectDesktopHome(store: DriveConnectionStore, drive: string) {
  return routers.get(store)?.connectForSignIn(drive) ?? false;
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
    !route?.pending ||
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
    onManagedLogout(router.reset),
    onManagedSessionChanged(router.reset),
  ];

  return () => {
    routers.delete(store);
    store.setDriveServerResolver(undefined);
    cleanup.forEach(stop => stop());
    router.reset();
  };
}
