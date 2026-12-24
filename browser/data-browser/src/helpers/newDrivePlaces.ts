import type { Store } from '@tomic/react';
import { isClientDbEnabled } from './clientDbMode';
import { isAccountServiceNode } from './managed/cloudSync';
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

/** This device, or the origin of a server. */
export type NewDrivePlace = 'device' | (string & {});

export type NewDrivePlaces = {
  places: NewDrivePlace[];
  /** What is chosen until the person picks something else. */
  initial: NewDrivePlace;
  /** The server that would have been chosen, but gave no answer just now. */
  unanswered?: string;
};

const LAST_CHOICE_KEY = 'newDrivePlace';
const PROBE_MS = 2_000;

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
async function askServer(
  server: string,
): Promise<'open' | 'closed' | 'silent'> {
  if (isOriginWithoutNode(server) || isAccountServiceNode(server))
    return 'closed';
  const info = await withDeadline(
    fetchManagedInfo(server),
    PROBE_MS,
    undefined,
  );
  // A managed node only takes drives that were enrolled for it.
  if (info?.managed) return 'closed';
  if (!info || !isAtomicServer(info)) return 'silent';

  return info.acceptsNewDrives === false ? 'closed' : 'open';
}

/**
 * Where a new drive can live, and which of those is chosen at first. The only
 * place with this rule.
 *
 * The first choice is the person's last one while it is still possible.
 * Without one it is this device in the desktop and Flutter apps, and the server
 * that serves the app in a browser; when that server takes no new drives (a
 * managed node, or no node at all) it is this device. The server the app is
 * connected to plays no part: that one follows the drive that is open.
 */
export async function getNewDrivePlaces(
  store: Pick<Store, 'noServer' | 'getClientDb'>,
): Promise<NewDrivePlaces> {
  // The Flutter app's web view: the app's own store is all there is.
  if (store.noServer) return { places: ['device'], initial: 'device' };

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
  const answers = await Promise.all(servers.map(askServer));
  const open = servers.filter((_, i) => answers[i] === 'open');

  // A browser keeps a drive in its local database, which not every one has.
  const deviceKeepsDrives =
    native ||
    (isClientDbEnabled() && !store.getClientDb()?.unsupportedEnvironment);
  const places: NewDrivePlace[] =
    deviceKeepsDrives || !open.length ? ['device', ...open] : open;

  const last = lastChoice();
  const wanted =
    last === 'device' || (last && servers.includes(last))
      ? last
      : native
        ? 'device'
        : new URL(appServer).origin;
  const fallback = [native ? 'device' : new URL(appServer).origin, 'device'];
  const initial =
    [wanted, ...fallback].find(place => places.includes(place)) ?? places[0];

  return {
    places,
    initial,
    unanswered:
      answers[servers.indexOf(wanted)] === 'silent' ? wanted : undefined,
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
  if (place !== 'device') return { server: place };
  if (store.noServer) return {};

  return isRunningInTauri()
    ? { server: getLocalServerOrigin() }
    : { unhosted: true };
}
