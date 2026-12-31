import { canonicalizeScheme, isLoopbackHost } from '@tomic/lib';
import { isDev } from '../config';
import { isAccountServiceNode } from './managed/cloudSync';

const ServerURLStorageKEY = 'serverUrl';
const KnownServersKEY = 'knownServers';
/**
 * Set only when the user picked a server themselves — the connect dialog, the
 * Sync page, a `?server=` link.
 *
 * Opening a drive whose subject is an http(s) URL also repoints the app at
 * that origin, and that used to be persisted identically. A drive switcher
 * holding a couple of dozen `https://atomicdata.dev/drive/…` entries therefore
 * wrote the public server into storage on the first visit to any of them, and
 * every later launch booted there — including the desktop app, which has its
 * own node and should have been using it. The two cases look the same in
 * storage unless we record which one it was.
 */
const ServerURLExplicitKEY = 'serverUrlExplicit';
/**
 * Per server that a refused drive was found on: where the app was before. One
 * drive moves the whole app there, also after a reload, and a drive that no one
 * names a server for would then be asked of a server that never had it.
 */
const ServerBeforeKEY = 'serverUrlBefore';
/** `[agent, drive, server]` for each server the person did not want to open a
 * drive on. */
const DeclinedServersKEY = 'serverUrlDeclined';

// Atomic-Server URLs must be fetchable over HTTP/HTTPS.
// Anything else — notably `tauri://localhost` left over from earlier buggy builds —
// is silently rejected on read so it can't poison downstream fetches.
const isValidServerUrl = (url: unknown): url is string =>
  typeof url === 'string' &&
  (url.startsWith('http://') || url.startsWith('https://'));

function readServersBefore(): Record<string, unknown> {
  try {
    return JSON.parse(localStorage.getItem(ServerBeforeKEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

function readDeclinedServers(): [string, string, string][] {
  try {
    const stored = JSON.parse(localStorage.getItem(DeclinedServersKEY) ?? '[]');

    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

/** A drive has two spellings, and each route has its own. */
const sameDrive = (a: string, b: string) =>
  canonicalizeScheme(a) === canonicalizeScheme(b);

export const serverURLStorage = {
  /**
   * @param explicit the user chose this server, as opposed to it being
   *   inferred from a drive they opened. Only an explicit choice outranks an
   *   embedded node — see `wasExplicitlyChosen`.
   */
  set(url: string, explicit = false) {
    if (!isValidServerUrl(url)) return;
    localStorage.setItem(ServerURLStorageKEY, JSON.stringify(url));

    if (explicit) {
      localStorage.setItem(ServerURLExplicitKEY, JSON.stringify(url));
    } else {
      // A drive-derived repoint supersedes whatever was chosen before, so the
      // stale marker must not keep vouching for a server we are leaving.
      localStorage.removeItem(ServerURLExplicitKEY);
    }

    this.addKnownServer(url);
  },

  /** Whether the stored server is one the user actually picked. */
  wasExplicitlyChosen(): boolean {
    try {
      const marked = JSON.parse(
        localStorage.getItem(ServerURLExplicitKEY) as string,
      );

      return isValidServerUrl(marked) && marked === this.get();
    } catch {
      return false;
    }
  },
  /**
   * The server that outranks a device's own embedded node: one the person
   * chose, unless it is a cloud node of the account service. 0.41.4 stored
   * such a node as chosen by itself (the sign-in check repointed the app to
   * the node hosting the current drive), and the embedded node syncs with it
   * anyway. Indistinguishable from choosing it by hand, so that loses too.
   *
   * Neither does a server on this machine in a development build. All of those
   * share the storage of vite's origin, so it is the node of another build, or
   * of the installed app: the window would show that app's data while the native
   * half works in its own.
   */
  chosenOverEmbeddedNode(): string | undefined {
    const url = this.get();

    return url &&
      this.wasExplicitlyChosen() &&
      !isAccountServiceNode(url) &&
      !(isDev() && isLoopbackHost(new URL(url).hostname))
      ? url
      : undefined;
  },
  /** One drive takes the app from `current` to `found`. */
  setBefore(found: string, current: string) {
    const before = this.getBefore(current) ?? current;
    if (before === found) return;

    localStorage.setItem(
      ServerBeforeKEY,
      JSON.stringify({ ...readServersBefore(), [found]: before }),
    );
  },
  /** The server the app was on before one drive took it to `url`. Not when the
   * person has since chosen `url` themselves. */
  getBefore(url: string): string | undefined {
    if (this.wasExplicitlyChosen() && this.get() === url) return undefined;
    const before = readServersBefore()[url];

    return isValidServerUrl(before) ? before : undefined;
  },
  /** `url` is where the person works from now on, not only for one drive. */
  forgetBefore(url: string) {
    const { [url]: before, ...rest } = readServersBefore();
    if (before) localStorage.setItem(ServerBeforeKEY, JSON.stringify(rest));
  },
  /** The person did not want to open `drive` on `url`. */
  decline(agent: string, drive: string, url: string) {
    localStorage.setItem(
      DeclinedServersKEY,
      JSON.stringify([
        ...readDeclinedServers().filter(
          ([a, d, u]) => a !== agent || !sameDrive(d, drive) || u !== url,
        ),
        [agent, drive, url],
      ]),
    );
  },
  /** The servers that this person did not want to open `drive` on, the last
   * one at the end. */
  getDeclined(agent: string, drive: string): string[] {
    return readDeclinedServers()
      .filter(([a, d]) => a === agent && sameDrive(d, drive))
      .map(([, , url]) => url)
      .filter(isValidServerUrl);
  },
  forgetDeclined(agent: string, drive: string) {
    localStorage.setItem(
      DeclinedServersKEY,
      JSON.stringify(
        readDeclinedServers().filter(
          ([a, d]) => a !== agent || !sameDrive(d, drive),
        ),
      ),
    );
  },
  get(): string | undefined {
    try {
      const val = localStorage.getItem(ServerURLStorageKEY);
      const parsed = JSON.parse(val as string);

      return isValidServerUrl(parsed) ? parsed : undefined;
    } catch (e) {
      return undefined;
    }
  },
  addKnownServer(url: string) {
    if (!isValidServerUrl(url)) return;

    try {
      const urlObj = new URL(url);
      const origin = urlObj.origin;
      if (!isValidServerUrl(origin)) return;
      const known = this.getKnownServers();

      if (!known.includes(origin)) {
        localStorage.setItem(
          KnownServersKEY,
          JSON.stringify([...known, origin]),
        );
      }
    } catch (e) {
      // Not a valid URL, ignore
    }
  },
  /** Everything actually stored, unfiltered — the basis for any write. */
  getStoredServers(): string[] {
    try {
      const val = localStorage.getItem(KnownServersKEY);

      if (!val) return [];

      return (JSON.parse(val) as string[]).filter(isValidServerUrl);
    } catch (e) {
      return [];
    }
  },
  getKnownServers(): string[] {
    const servers = this.getStoredServers();

    if (!isDev()) {
      return servers;
    }

    // In dev the app is served from vite's own origin, which is not a server
    // worth listing. A display concern only — see `removeKnownServer`.
    return servers.filter(server => server !== window.location.origin);
  },
  removeKnownServer(url: string) {
    // Reads raw storage, not `getKnownServers()`: that applies the dev-only
    // display filter above, so writing its result back silently deleted the
    // current origin from storage as a side effect of removing something else.
    const stored = this.getStoredServers();
    localStorage.setItem(
      KnownServersKEY,
      JSON.stringify(stored.filter((s: string) => s !== url)),
    );
  },
};
