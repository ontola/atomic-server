import {
  server,
  type PluginManifest,
  type Resource,
  type Store,
} from '@tomic/react';
import { findOwningDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { setLocalStorageValue } from '@tomic/resource-ui/hooks/useLocalStorage';
import { readConsent, type ReadConsent } from '@chunks/AppPage/appReads';
import { grantIdentity } from '@views/PluginView/grantIdentity';
import type { PluginPermissions } from '@views/PluginView/useStoredPluginGrants';

/** Who started what a plugin is about to do. */
export type StartedBy = 'person' | 'assistant';

/** Shows a question about the plugin with this subject. */
type Asker = (plugin: string, origin: string) => Promise<boolean>;

let asker: Asker | undefined;

/**
 * Sets who shows the questions: the web app (`PluginContactQuestion`). The
 * hidden page behind the Flutter app has nobody looking at it, so none there.
 */
export function onPluginContact(ask: Asker): () => void {
  asker = ask;

  return () => {
    if (asker === ask) asker = undefined;
  };
}

/** The servers a plugin says it contacts, as origins. */
export function declaredOrigins(manifest: PluginManifest): string[] {
  const urls = [
    ...(manifest.operations ?? []).map(operation => operation.url),
    ...manifest.secrets.map(secret => secret.origin),
    ...(manifest.network?.origins ?? []),
  ];

  return urls.flatMap(url => URL.parse(url)?.origin ?? []);
}

/** The assistant's, by plugin: it can try again, but not ask again. */
const sessions = new Map<string, ReadConsent>();

/** One question at a time, whoever needs it. */
let last: Promise<unknown> = Promise.resolve();

/**
 * Before a plugin that is still being written contacts `origins` from the
 * server, the person allows each once. Kept and taken back where the answers
 * for drive apps are. An Installation runs the release that was approved when
 * it was installed, so there is no question for it.
 *
 * Returns the origins that are allowed, for the server to hold the plugin to:
 * it works out by itself what the plugin declares. None for an Installation.
 */
export async function requireContacts(
  store: Store,
  target: { plugin: string; drive: string },
  origins: string[],
  by: StartedBy,
): Promise<string[] | undefined> {
  if (runsRelease(await store.getResource(target.plugin))) return;

  const key = grantIdentity(
    store.getServerUrl(),
    (await findOwningDrive(store, target.plugin)) ?? target.drive,
    store.getAgent()?.subject ?? '',
    target.plugin,
  );
  const allowed = () => stored(key)?.contact?.allowed ?? [];

  const ask = (origin: string) => {
    const answer = last.then(async () => {
      if (allowed().includes(origin)) return true;
      if (!(await asker?.(target.plugin, origin))) return false;
      const all = stored(key);
      const nothing = { allowAll: false, allowed: [] };
      setLocalStorageValue<PluginPermissions>(key, {
        read: nothing,
        write: nothing,
        ...all,
        contact: {
          allowAll: false,
          allowed: [...(all?.contact?.allowed ?? []), origin],
        },
      });

      return true;
    });
    last = answer.catch(() => undefined);

    return answer;
  };

  const session =
    sessions.get(key) ??
    readConsent(
      () => [],
      async () => false,
      { granted: allowed, ask },
    );
  sessions.set(key, session);

  for (const origin of new Set(origins)) {
    if (allowed().includes(origin)) continue;
    const { host } = new URL(origin);

    if (!asker) throw new Error(unanswerable(host));
    if (by === 'person' ? await ask(origin) : await session.askContact(origin))
      continue;

    throw new Error(
      by === 'person' ? refusedPerson(host) : refusedAssistant(host),
    );
  }

  return allowed();
}

/** What the server goes by too (`pinned_release`). */
const runsRelease = (plugin: Resource): boolean =>
  plugin.hasClasses(server.classes.installation) &&
  !!plugin.get(server.properties.releaseId);

function refusedPerson(host: string): string {
  return `You have not allowed this app to contact ${host}.`;
}

const refusedAssistant = (host: string) =>
  /* @wc-ignore */ `The person has not allowed this plugin to contact ${host}. Do not try again by yourself: tell them. They are asked again when they press Run on the plugin's page.`;

const unanswerable = (host: string) =>
  /* @wc-ignore */ `This plugin contacts ${host}, and the person cannot be asked about that here. Tell them to open the plugin's page in the web app and press Run there.`;

function stored(key: string): PluginPermissions | undefined {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}
