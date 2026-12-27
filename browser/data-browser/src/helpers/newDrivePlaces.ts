import type { Agent, Store } from '@tomic/react';
import { newDriveServersOnHost, type ServerAnswer } from '../embed/hostActions';
import { isClientDbEnabled } from './clientDbMode';
import { getCloudServerPrice } from './managed/accountProviders';
import { hasManagedApi } from './managed/api';
import {
  getAccountServiceUrl,
  isAccountServiceNode,
} from './managed/cloudSync';
import { fetchManagedInfo, isAtomicServer } from './managedServer';
import { isOriginWithoutNode } from './originNode';
import { serverURLStorage } from './serverURLStorage';
import { sameOrigin } from './serverUrl';
import {
  getAppServerUrl,
  getLocalServerOrigin,
  isRunningInTauri,
} from './tauri';
import { withDeadline } from './withDeadline';

/**
 * This device, a Cloud Server still to be turned on, or the origin of a server.
 * `cloud` makes the drive on this device and opens its Sync page. Making the
 * drive never enrolls it or starts a plan; the person does that there.
 */
export type NewDrivePlace = 'device' | 'cloud' | (string & {});

export type NewDrivePlaces = {
  places: NewDrivePlace[];
  /** What is chosen until the person picks something else. */
  initial: NewDrivePlace;
  /** The server that would have been chosen, but gave no answer just now. */
  unanswered?: string;
  /** What the account service says Cloud Server costs, when it is offered. */
  cloudPrice?: string;
  /** The Flutter app only: the one server it exchanges changes with now. */
  inUse?: string;
};

const LAST_CHOICE_KEY = 'newDrivePlace';
const PROBE_MS = 2_000;
/** The app asks its servers itself, each with its own deadline. */
const HOST_PROBE_MS = 5_000;

export function rememberNewDrivePlace(place: NewDrivePlace): void {
  try {
    localStorage.setItem(LAST_CHOICE_KEY, place);
  } catch {
    // Without storage the default applies next time.
  }
}

function lastChoice(): string | null {
  try {
    return localStorage.getItem(LAST_CHOICE_KEY);
  } catch {
    return null;
  }
}

/** Whether a server takes a new drive from this person, or did not say. */
async function askServer(server: string, agent?: Agent): Promise<ServerAnswer> {
  if (isOriginWithoutNode(server) || isAccountServiceNode(server))
    return 'closed';
  const info = await withDeadline(
    // Signed as this person where there is one: a node with an owner answers
    // yes to its own owner's probe, and that is the server this person is
    // most likely to want for a new drive.
    fetchManagedInfo(server, agent),
    PROBE_MS,
    undefined,
  );
  // A managed node only takes drives that were enrolled for it.
  if (info?.managed) return 'closed';
  if (!info || !isAtomicServer(info)) return 'silent';

  return info.acceptsNewDrives === false ? 'closed' : 'open';
}

type FoundServers = {
  servers: string[];
  answers: ServerAnswer[];
  inUse?: string;
};

/** The servers of the Flutter app, which the page around it cannot reach. An
 * app that does not know the call has none to offer. */
async function askApp(): Promise<FoundServers> {
  const found = await withDeadline(
    newDriveServersOnHost(),
    HOST_PROBE_MS,
    null,
  );
  const servers = found?.servers ?? [];

  return {
    servers: servers.map(s => s.url),
    answers: servers.map(s =>
      isAccountServiceNode(s.url) ? 'closed' : s.answer,
    ),
    inUse: found?.inUse,
  };
}

async function askKnownServers(agent?: Agent): Promise<FoundServers> {
  const native = isRunningInTauri();
  const appServer = getAppServerUrl();
  const servers = [
    ...new Set(
      [...(native ? [] : [appServer]), ...serverURLStorage.getKnownServers()]
        .map(url => new URL(url).origin)
        // On desktop this is the node inside the app: "this device".
        .filter(origin => !native || !sameOrigin(origin, appServer)),
    ),
  ];

  return {
    servers,
    answers: await Promise.all(servers.map(s => askServer(s, agent))),
  };
}

/**
 * What Cloud Server costs, or undefined when it is not offered: the account
 * service has to say that it sells one. Only asked where the app already works
 * with that service (signed in or not), so a self-hosted app contacts nobody.
 */
async function askCloudPrice(): Promise<string | undefined> {
  const service = hasManagedApi() && getAccountServiceUrl();
  if (!service) return undefined;

  return withDeadline(getCloudServerPrice(service), PROBE_MS, undefined);
}

/**
 * Where a new drive can live, and which of those is chosen at first. The only
 * place with this rule.
 *
 * The first choice is the person's last one while it is still possible.
 * Without one it is this device in the desktop and Flutter apps, and the server
 * that serves the app in a browser; when that server takes no new drives (a
 * managed node, or no node at all) it is this device. The server the app is
 * connected to plays no part: that one follows the drive that is open. Cloud
 * Server is only first for someone who picked it last time.
 */
export async function getNewDrivePlaces(
  store: Pick<Store, 'noServer' | 'getClientDb' | 'getAgent'>,
): Promise<NewDrivePlaces> {
  // The Flutter app's page has no Cloud Server: selling one inside an app
  // from a store has rules of its own.
  const native = store.noServer || isRunningInTauri();
  // Servers are asked as this person, so a node with an owner can answer
  // yes to the one person whose drive it would take.
  const agent = store.getAgent();
  const [{ servers, answers, inUse }, price] = await Promise.all([
    store.noServer ? askApp() : askKnownServers(agent),
    store.noServer ? undefined : askCloudPrice(),
  ]);
  const open = servers.filter((_, i) => answers[i] === 'open');

  // A browser keeps a drive in its local database, which not every one has.
  const deviceKeepsDrives =
    native ||
    (isClientDbEnabled() && !store.getClientDb()?.unsupportedEnvironment);
  // Until it is turned on, a Cloud Server drive is a drive on this device.
  const cloudPrice = deviceKeepsDrives ? price : undefined;
  const places: NewDrivePlace[] = [
    ...(deviceKeepsDrives || !open.length ? ['device'] : []),
    ...open,
    ...(cloudPrice ? ['cloud'] : []),
  ];

  const last = lastChoice();
  const usual = native ? 'device' : new URL(getAppServerUrl()).origin;
  const wanted =
    last && ['device', 'cloud', ...servers].includes(last) ? last : usual;
  const initial =
    [wanted, usual, 'device'].find(place => places.includes(place)) ??
    places[0];

  return {
    places,
    initial,
    unanswered:
      answers[servers.indexOf(wanted)] === 'silent' ? wanted : undefined,
    cloudPrice,
    inUse,
  };
}

/** Whether to ask: there is a choice, or the expected server is missing. */
export function hasPlaceChoice({
  places,
  unanswered,
}: NewDrivePlaces): boolean {
  return places.length > 1 || !!unanswered;
}

/** What `store.createDrive` needs to put a drive on `place`. */
export function createOptionsFor(
  store: Pick<Store, 'noServer'>,
  place: NewDrivePlace,
): { unhosted?: true; server?: string } {
  // The Flutter app moves the drive to its server afterwards.
  if (store.noServer) return {};
  if (place !== 'device' && place !== 'cloud') return { server: place };

  return isRunningInTauri()
    ? { server: getLocalServerOrigin() }
    : { unhosted: true };
}
