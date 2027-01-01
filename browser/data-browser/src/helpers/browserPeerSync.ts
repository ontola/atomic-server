import { canonicalizeScheme, isLoopbackHost } from '@tomic/lib';
import { paths } from '../routes/paths';
import { fetchManagedInfo, fetchNodeDriveUsage } from './managedServer';
import { reopenArrivedDrive } from './driveData';
import { isClientDbEnabled } from './clientDbMode';
import { accountHostsDrive, settleDriveInView } from './managed/arrivedDrive';
import { drivesOnServers } from './managed/desktopDrive';
import { sameOrigin } from './serverUrl';
import { getLocalServerOrigin, isRunningInTauri } from './tauri';
import {
  BrowserPeerSync,
  randomPeerToken,
  server,
  type Store,
  isAtomicIdentifier,
  isAgentSubject,
} from '@tomic/lib';

export interface SavedPeerLink {
  drive: string;
  room: string;
  signalingUrl: string;
  expectedPeer?: string;
  invitation?: string;
  /** The drive was put on the person's list, see `listJoinedDrives`. */
  listed?: boolean;
}

export interface PeerLinkStatus {
  /** What there is to say while no device is connected. */
  text: string;
  /** How many devices are connected now, browsers and apps. */
  connected: number;
}

const active = new WeakMap<Store, Map<string, BrowserPeerSync>>();
const statuses = new Map<string, PeerLinkStatus>();

export const PEER_LINK_CHANGED = 'atomic-peer-link-changed';
const key = (store: Store) => `atomic.peerLinks.${store.getAgent()?.subject}`;

export function savedPeerLinks(store: Store): SavedPeerLink[] {
  try {
    const links: unknown = JSON.parse(localStorage.getItem(key(store)) ?? '[]');
    if (!Array.isArray(links)) return [];

    return links.filter(
      (link): link is SavedPeerLink =>
        !!link &&
        typeof link.drive === 'string' &&
        typeof link.signalingUrl === 'string' &&
        typeof link.room === 'string' &&
        /^[a-f0-9]{64}$/.test(link.room) &&
        (link.expectedPeer === undefined ||
          typeof link.expectedPeer === 'string'),
    );
  } catch {
    return [];
  }
}

// Compared by its callers, so it stays in English like the other statuses.
const NOT_CONNECTED: PeerLinkStatus = {
  text: /* @wc-ignore */ 'Not connected',
  connected: 0,
};

export function peerLinkStatus(drive: string): PeerLinkStatus {
  return statuses.get(canonicalizeScheme(drive)) ?? NOT_CONNECTED;
}

function setStatus(drive: string, text: string, connected: number): void {
  statuses.set(canonicalizeScheme(drive), { text, connected });
  window.dispatchEvent(new Event(PEER_LINK_CHANGED));
}

export function savePeerLink(store: Store, link: SavedPeerLink): void {
  if (
    savedPeerLinks(store).some(
      existing => JSON.stringify(existing) === JSON.stringify(link),
    )
  )
    return;
  const links = savedPeerLinks(store).filter(
    existing => existing.drive !== link.drive,
  );
  localStorage.setItem(key(store), JSON.stringify([...links, link]));
  closeLink(store, link.drive);
  window.dispatchEvent(new Event(PEER_LINK_CHANGED));
}

/** Drives of which the person just opened an invite to edit. Not stored: a
 * link that is resumed later must not bring back a right that was taken away. */
const asking = new Set<string>();

/**
 * Asks who made the saved invite of `drive` for the right to edit it, also when
 * the drive is here already. The link opens again for that, see
 * {@link resumePeerLinks}.
 */
export function askToEdit(store: Store, drive: string): void {
  asking.add(drive);
  closeLink(store, drive);
}

/** Remembers that the drive of `link` is on the person's list. */
export function markPeerLinkListed(store: Store, link: SavedPeerLink): void {
  const links = savedPeerLinks(store).map(saved =>
    saved.drive === link.drive ? { ...saved, listed: true } : saved,
  );
  localStorage.setItem(key(store), JSON.stringify(links));
}

function closeLink(store: Store, drive: string): void {
  for (const id of [drive, `automatic:${drive}`]) {
    active.get(store)?.get(id)?.close();
    active.get(store)?.delete(id);
  }
}

/** Stops and forgets the saved peer link for `drive`, under either spelling. */
export function forgetPeerLink(store: Store, drive: string): void {
  const wanted = canonicalizeScheme(drive);
  const links = savedPeerLinks(store);
  const kept = links.filter(link => canonicalizeScheme(link.drive) !== wanted);
  localStorage.setItem(key(store), JSON.stringify(kept));
  links.forEach(link => kept.includes(link) || closeLink(store, link.drive));
  window.dispatchEvent(new Event(PEER_LINK_CHANGED));
}

/**
 * Whether the app's own node syncs with other devices instead of the page: the
 * desktop app, where the data is in the node and the page has no database.
 */
export const nodeSyncsPeers = (): boolean =>
  isRunningInTauri() && !isClientDbEnabled();

/** Whether `drive` is shown from the desktop app's own node: on no server that
 * someone else can reach. */
export const isOnlyOnNode = (store: Store, drive: string): boolean =>
  nodeSyncsPeers() &&
  sameOrigin(getLocalServerOrigin(), store.getServerUrl(drive));

/** How the node says a drive is doing. */
interface NodeDriveStatus {
  drive: string;
  discoverable: boolean;
  connected: number;
  last_error: string | null;
}

/**
 * Tells the node of the desktop app what to sync with other devices, and reads
 * how that goes. The sync itself is `atomic_lib::sync::webrtc`, started by
 * `desktop/src/peer_sync.rs`.
 *
 * Without an agent it stops. That is never a page that still loads, whose
 * connections should go on: the app reads the session before it makes the
 * store (`App.tsx`), so nobody is signed in, or the device lock is on.
 */
async function syncPeersOnNode(store: Store): Promise<void> {
  const agent = nodeSyncsPeers() ? store.getAgent()?.subject : undefined;
  const { invoke } = await import('@tauri-apps/api/core');
  const drives = await invoke<NodeDriveStatus[]>('peer_sync', {
    plan: agent
      ? {
          agent,
          signalingUrl: configuredPeerSignalingUrl(),
          hosted: drivesOnServers(store),
          links: savedPeerLinks(store).map(link => ({
            ...link,
            asksToEdit: asking.has(link.drive),
          })),
        }
      : null,
  });
  // Another account since: the next call is about that one.
  if (!agent || store.getAgent()?.subject !== agent) return;

  const before = JSON.stringify([...statuses]);
  statuses.clear();

  for (const { drive, connected, discoverable, last_error } of drives) {
    const failed = last_error ? ` (last attempt failed: ${last_error})` : '';
    statuses.set(drive, {
      text: !discoverable && last_error ? last_error : nodeWaiting + failed,
      connected,
    });
  }

  if (JSON.stringify([...statuses]) !== before)
    window.dispatchEvent(new Event(PEER_LINK_CHANGED));

  const invited = savedPeerLinks(store).map(link =>
    canonicalizeScheme(link.drive),
  );

  for (const { drive, connected } of drives) {
    // The node just got a drive that this page could not show, or that it was
    // invited to and never asked for.
    const shown = store.resources.get(store.normalizeSubject(drive));
    if (connected && (shown ? shown.error : invited.includes(drive)))
      await reopenArrivedDrive(store, drive);
  }
}

const nodeWaiting = /* @wc-ignore */ 'Waiting for a peer';

/** The node is still starting, or this is an older app without the command. */
const nodeNotReady = () => undefined;

export function resumePeerLinks(store: Store): void {
  if (isRunningInTauri()) void syncPeersOnNode(store).catch(nodeNotReady);
  if (!store.getAgent() || !store.getClientDb()) return;
  let links = active.get(store);

  if (!links) {
    links = new Map();
    active.set(store, links);
  }

  for (const link of savedPeerLinks(store)) {
    if (links.has(link.drive)) continue;

    try {
      links.set(
        link.drive,
        new BrowserPeerSync(store, {
          ...link,
          asksToEdit: asking.delete(link.drive),
          iceServers: import.meta.env.VITE_ATOMIC_ICE_SERVERS
            ? JSON.parse(import.meta.env.VITE_ATOMIC_ICE_SERVERS)
            : undefined,
          onStatus: (status, connected) =>
            setStatus(link.drive, status, connected),
        }),
      );
    } catch (error) {
      setStatus(link.drive, String(error), 0);
    }
  }
}

export function stopPeerLinks(store: Store): void {
  for (const link of active.get(store)?.values() ?? []) link.close();
  active.delete(store);
  asking.clear();
  statuses.clear();
}

/** Local storage key for a signalling service the person chose themselves. */
export const PEER_SIGNALING_SETTING = 'peer-signaling-url';

export const NO_PEER_SIGNALING =
  'Peer-to-peer sharing needs a signalling service, and none is configured. Nothing is contacted until one is.';

/** The part of a Drive resource that names its signalling service. */
type DriveSignalingSource = { get(property: string): unknown };

/** Only a secure address, or a loopback one for local development. */
function acceptableSignalingUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    const secure = url.protocol === 'wss:' || url.protocol === 'https:';
    const loopback =
      (url.protocol === 'ws:' || url.protocol === 'http:') &&
      isLoopbackHost(url.hostname);

    return secure || loopback ? url : null;
  } catch {
    return null;
  }
}

function websocketUrl(endpoint: URL): string {
  if (endpoint.protocol === 'https:') endpoint.protocol = 'wss:';
  if (endpoint.protocol === 'http:') endpoint.protocol = 'ws:';

  return endpoint.toString();
}

function chosenSignalingUrl(): URL | null {
  try {
    const chosen = localStorage.getItem(PEER_SIGNALING_SETTING);

    return chosen ? acceptableSignalingUrl(chosen) : null;
  } catch {
    return null;
  }
}

/**
 * The signalling service a drive names for its members (its `signalingUrl`
 * property), validated like a person's own choice, or null when it has none or
 * the value is not acceptable. Nothing is dialled for a rejected value.
 */
export function driveSignalingUrl(
  drive: DriveSignalingSource | undefined,
): string | null {
  const named = drive?.get(server.properties.signalingUrl);
  if (typeof named !== 'string' || !named.trim()) return null;
  const endpoint = acceptableSignalingUrl(named.trim());

  return endpoint ? websocketUrl(endpoint) : null;
}

/** A drive's own signalling service first, then the global resolution. */
export function peerSignalingUrlForDrive(
  drive: DriveSignalingSource | undefined,
): string | null {
  return driveSignalingUrl(drive) ?? configuredPeerSignalingUrl();
}

/**
 * The signalling service peers meet through, or null when none is configured.
 *
 * There is no built-in default. Discovery announces a hash of every local drive
 * and the device's address to whoever runs the service, so a build that was not
 * pointed at one contacts nobody. A hosted distribution is compiled against its
 * own portal (`VITE_MANAGED_PORTAL_URL`), a community rendezvous is named with
 * `VITE_ATOMIC_SIGNALING_URL`, and a person can choose one at runtime with the
 * `peer-signaling-url` setting. An app served from a SaaS staging host keeps
 * using that host's service, since it already talks to it.
 */
export function configuredPeerSignalingUrl(): string | null {
  const explicit = import.meta.env.VITE_ATOMIC_SIGNALING_URL;
  const portal =
    import.meta.env.VITE_MANAGED_PORTAL_URL ||
    (window.location.hostname === 'staging.atomicserver.eu' ||
    window.location.hostname.endsWith('.staging.atomicserver.eu')
      ? 'https://staging.atomicserver.eu'
      : undefined);
  let endpoint: URL | null = chosenSignalingUrl();

  try {
    if (!endpoint && (explicit || portal))
      endpoint = new URL(explicit || '/webrtc-signal', portal);
  } catch {
    return null;
  }

  return endpoint ? websocketUrl(endpoint) : null;
}

/** For actions the person started: refuse instead of quietly dialling nobody. */
export function requirePeerSignalingUrl(drive?: DriveSignalingSource): string {
  const url = peerSignalingUrlForDrive(drive);
  if (!url) throw new Error(NO_PEER_SIGNALING);

  return url;
}

export function createPeerLink(
  store: Store,
  drive: string,
): { link: SavedPeerLink; invitation: string } {
  const link = savedPeerLinks(store).find(
    existing => existing.drive === drive,
  ) ?? {
    drive,
    room: randomPeerToken(),
    signalingUrl: requirePeerSignalingUrl(store.resources?.get(drive)),
  };
  const invite = { ...link, expectedPeer: store.getAgent()?.subject };
  const url = new URL(paths.sync, window.location.origin);
  url.searchParams.set('drive', drive);
  url.hash = `peer=${btoa(JSON.stringify(invite))}`;

  return { link, invitation: url.toString() };
}

export function parsePeerLink(invitation: string): SavedPeerLink {
  const url = new URL(invitation);
  const encoded = new URLSearchParams(url.hash.slice(1)).get('peer');
  if (!encoded || encoded.length > 8192) throw new Error('Invalid peer link');
  const link = JSON.parse(atob(encoded));
  if (
    typeof link.drive !== 'string' ||
    !isAtomicIdentifier(link.drive) ||
    link.drive.includes('#') ||
    link.drive.includes('?') ||
    !/^[a-f0-9]{64}$/.test(link.room) ||
    typeof link.expectedPeer !== 'string' ||
    !isAgentSubject(link.expectedPeer) ||
    typeof link.signalingUrl !== 'string'
  )
    throw new Error('Invalid peer link');

  return {
    drive: link.drive,
    room: link.room,
    signalingUrl: link.signalingUrl,
    expectedPeer: link.expectedPeer,
  };
}

/** Discovery is not authorization: signed sessions still enforce drive ACLs. */
export async function automaticPeerRoom(raw: string): Promise<string> {
  const drive = canonicalizeScheme(raw);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`atomic-browser-drive-v1:${drive}`),
  );

  return Array.from(new Uint8Array(digest), byte =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

const discovering = new WeakSet<Store>();
const managedByOrigin = new Map<string, Promise<boolean>>();

const DRIVE_HOSTING_TTL_MS = 60_000;
const hostingByDrive = new Map<
  string,
  { at: number; hosted: Promise<boolean> }
>();

/**
 * Does the managed node really host this drive? The node answers for itself
 * (`/drive-usage`); a node that does not say, or cannot be asked, counts as
 * hosting, as before. A drive it explicitly does not admit is not hosted.
 */
function nodeHostsDrive(
  store: Store,
  serverUrl: string,
  drive: string,
  agent: NonNullable<ReturnType<Store['getAgent']>>,
): Promise<boolean> {
  const cacheKey = `${serverUrl} ${drive}`;
  const cached = hostingByDrive.get(cacheKey);

  if (cached && Date.now() - cached.at < DRIVE_HOSTING_TTL_MS) {
    return cached.hosted;
  }

  const hosted = fetchNodeDriveUsage(serverUrl, drive, agent).then(
    usage => usage?.enrolled !== false,
  );
  hostingByDrive.set(cacheKey, { at: Date.now(), hosted });

  return hosted;
}

/**
 * Does this drive sync through a Cloud Server? Such a drive reaches every member
 * through the node, so peers add nothing and only spend the shared budget of
 * peer sessions: a member with many drives hit "Too many peer sessions" while
 * their data was already on the server. Answered per server, once.
 *
 * Only a drive the node actually hosts counts. A drive that is live-synced to
 * a managed node that refuses it ("not enrolled", a free account's
 * non-personal drive) reaches no one through the node, so its automatic peer
 * room has to stay open: a phone joins every drive's room and would otherwise
 * never meet this browser.
 */
export async function driveUsesCloudServer(
  store: Store,
  drive: string,
): Promise<boolean> {
  const serverUrl = store.getServerUrl();
  const agent = store.getAgent();

  if (!serverUrl || !store.isLiveSyncedDrive(drive)) return false;
  if (store.isDriveRefusedByServer(drive)) return false;

  let managed = managedByOrigin.get(serverUrl);

  if (!managed) {
    managed = fetchManagedInfo(serverUrl).then(info => info.managed);
    managedByOrigin.set(serverUrl, managed);
  }

  if (!(await managed)) return false;

  return agent ? nodeHostsDrive(store, serverUrl, drive, agent) : true;
}

/** Rooms to be in before one more is opened for a drive that is not here yet.
 * The signalling service allows 32 per address, for every device behind it. */
const MAX_ROOMS = 24;

/** How long to leave a drive alone that is not here and that a server has. */
const HOSTED_RECHECK_MS = 10 * 60_000;
const foundHosted = new Map<string, number>();

/** Drives that are in the local database, canonical. Finding out reads the whole
 * drive resource, and this is asked every two seconds. */
const present = new WeakMap<object, Set<string>>();

export async function isPresent(
  db: NonNullable<ReturnType<Store['getClientDb']>>,
  drive: string,
): Promise<boolean> {
  const known = present.get(db) ?? new Set<string>();
  present.set(db, known);
  const id = canonicalizeScheme(drive);
  if (known.has(id)) return true;
  if (!(await db.getResourceWithSnapshot(drive)).snapshot) return false;
  known.add(id);

  return true;
}

/** Links whose drive was not here yet when they opened. */
const awaitingFirstCopy = new WeakSet<BrowserPeerSync>();

/**
 * The person's own private drive, and once that is here the drives it lists:
 * what a device that was only just signed in has to get from another one.
 */
async function ownDrives(store: Store): Promise<string[]> {
  try {
    const home = canonicalizeScheme(await store.privateDriveSubject());
    const loaded = store.resources.get(home);
    let listed: unknown;

    if (loaded?.isReady() && !loaded.error) {
      listed = loaded.get(server.properties.drives);
    } else {
      const stored = await store.getClientDb()!.getResourceWithSnapshot(home);
      listed =
        stored.jsonAd && JSON.parse(stored.jsonAd)[server.properties.drives];
    }

    const drives = Array.isArray(listed)
      ? listed.filter(drive => typeof drive === 'string')
      : [];

    return [home, ...drives.map(canonicalizeScheme)];
  } catch {
    // This device cannot tell which drive it is; the loaded drives still sync.
    return [];
  }
}

function openAutomaticLink(
  store: Store,
  agent: NonNullable<ReturnType<Store['getAgent']>>,
  drive: string,
  room: string,
  signalingUrl: string,
  current: () => boolean,
): BrowserPeerSync {
  return new BrowserPeerSync(store, {
    drive,
    room,
    signalingUrl,
    // Only this person's own devices may bring a drive that is not here, never
    // whoever happens to be in the room. Unused once the drive is here.
    expectedPeer: agent.subject,
    iceServers: import.meta.env.VITE_ATOMIC_ICE_SERVERS
      ? JSON.parse(import.meta.env.VITE_ATOMIC_ICE_SERVERS)
      : undefined,
    onStatus: (status, connected) => {
      if (current()) setStatus(drive, status, connected);
    },
  });
}

export async function discoverPeerDrives(store: Store): Promise<void> {
  const agent = store.getAgent();
  const db = store.getClientDb();
  // Automatic discovery is background traffic nobody asked for: a drive with
  // neither its own service nor a configured one must not reach anywhere.
  if (!agent || !db || discovering.has(store)) return;
  discovering.add(store);
  let links = active.get(store);

  if (!links) {
    links = new Map();
    active.set(store, links);
  }

  const current = () =>
    store.getAgent() === agent &&
    store.getClientDb() === db &&
    active.get(store) === links;

  const isLinked = (drive: string) =>
    links.has(`automatic:${drive}`) ||
    savedPeerLinks(store).some(link => link.drive === drive);

  try {
    for (const resource of store.resources.values()) {
      const drive = resource.subject;
      const id = `automatic:${drive}`;

      if (
        resource.isReady() &&
        resource.hasClasses(server.classes.drive) &&
        (await driveUsesCloudServer(store, drive))
      ) {
        links.get(id)?.close();
        links.delete(id);
        continue;
      }

      if (!current()) return;

      if (
        !isAtomicIdentifier(drive) ||
        !resource.isReady() ||
        resource.error ||
        !resource.hasClasses(server.classes.drive) ||
        isLinked(drive)
      )
        continue;

      const signalingUrl = peerSignalingUrlForDrive(resource);
      if (!signalingUrl) continue;

      try {
        // Never bootstrap trust from a discovered stranger's snapshot.
        if (!(await isPresent(db, drive))) continue;
        const room = await automaticPeerRoom(drive);
        if (!current()) return;
        links.set(
          id,
          openAutomaticLink(store, agent, drive, room, signalingUrl, current),
        );
      } catch {
        /* Retry after local storage becomes ready. */
      }
    }

    // The first copy on this device. After the drives that are here, so these
    // never take their place.
    const signalingUrl = configuredPeerSignalingUrl();
    if (!signalingUrl) return;

    const own = await ownDrives(store);
    void settleDriveInView(
      store,
      drive => own.includes(drive) && !!present.get(db)?.has(drive),
    );

    for (const drive of own) {
      if (!current()) return;
      const id = `automatic:${drive}`;
      const link = links.get(id);

      if (link && awaitingFirstCopy.has(link)) {
        try {
          if (!(await isPresent(db, drive))) continue;
          awaitingFirstCopy.delete(link);
          // Pages that could not show it look again.
          await reopenArrivedDrive(store, drive);
        } catch {
          /* The drive is stored; the next page load shows it. */
        }

        continue;
      }

      if (links.size >= MAX_ROOMS) continue;
      if (!isAtomicIdentifier(drive) || isLinked(drive)) continue;

      const hostedKey = `${agent.subject} ${drive}`;
      const hostedAt = foundHosted.get(hostedKey);
      if (hostedAt && Date.now() - hostedAt < HOSTED_RECHECK_MS) continue;

      try {
        // One that is here gets its room above, when it is loaded.
        if (await isPresent(db, drive)) continue;

        // Not knowing opens the room: the drive may be on no server at all.
        if (
          (await driveUsesCloudServer(store, drive)) ||
          (await accountHostsDrive(agent.subject, drive))
        ) {
          foundHosted.set(hostedKey, Date.now());
          continue;
        }

        const room = await automaticPeerRoom(drive);
        if (!current()) return;
        const opened = openAutomaticLink(
          store,
          agent,
          drive,
          room,
          signalingUrl,
          current,
        );
        links.set(id, opened);
        awaitingFirstCopy.add(opened);
      } catch {
        /* Retry after local storage becomes ready. */
      }
    }
  } finally {
    discovering.delete(store);
  }
}
