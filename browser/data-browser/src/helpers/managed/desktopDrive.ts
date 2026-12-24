// @wc-ignore-file
import {
  canonicalizeScheme,
  Client,
  isAtomicIdentifier,
  isLoopbackHost,
  isNotFound,
  isTransportError,
  schemeAlias,
  StoreEvents,
  server,
  toPublicHttpsOrigin,
  withDeadline,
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
    if (!response.ok) return;

    return nodeOrigin((await response.json()).http_origin, api);
  }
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

  // The timer remains available when the user visits another drive. Its
  // private log must stay on the personal node, even during a socket switch.
  function serverForDrive(drive: string) {
    const agent = store.getAgent();
    if (!agent?.privateDrive) return;
    const key = canonicalizeScheme(drive);
    if (canonicalizeScheme(agent.privateDrive) !== key) return;
    const chosen = serverURLStorage.chosenOverEmbeddedNode();
    // The store is on the chosen server, except while a drive that was made
    // on another one is open.
    if (chosen) return store.getServerUrl() === chosen ? undefined : chosen;
    if (active?.drive && canonicalizeScheme(active.drive) === key) return;

    const api = hasManagedApi() ? getManagedApiBase() : '';
    const personal =
      placements?.agent === agent.subject && placements?.api === api
        ? placement(placements.servers, key)
        : undefined;

    return (personal ? host(personal, api) : shared.get(key)?.origin) ?? home();
  }

  function reset() {
    placements = undefined;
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
      return store
        .fetchResourceFromServer(drive, {
          noWebSocket: true,
          setLoading: !cachedDrive(),
        })
        .then(
          () => undefined,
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
