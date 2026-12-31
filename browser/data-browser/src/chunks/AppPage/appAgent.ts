import {
  errorMessageFromResponse,
  isDefiniteRefusal,
  requireActive,
  server,
  signRequest,
  type LocalFirstApp,
  type Store,
} from '@tomic/react';
import { noServerHost } from './noServer';
import {
  handOverAppKey as handOverServerAppKey,
  hasPendingAppKey,
  issueKeptAppKey,
} from './appKeyHandover';
import { appDelivered, giveFirstAppKey, resumeAppKey } from './missingAppKey';

/** Device-only apps keep their key in the host; server apps retain a retryable handover. */
export async function handOverAppKey(
  store: Store,
  options: { drive: string; app: string; secret: string; agent?: string },
): Promise<void> {
  if (store.noServer) {
    await noServerHost(store).setAppAgent(
      options.drive,
      options.app,
      options.secret,
    );

    return;
  }

  // No node holds a device-only drive; its apps write as the person (see
  // `writeAsApp`), so there is no key to hand over. Once a server does host
  // the drive, `giveMissingAppKey` makes a new one.
  if (store.isUnhostedDrive(options.drive)) return;

  await handOverServerAppKey(store, options);
}

/**
 * Gives an app made by `createLocalFirstApp` its key. On a drive that a server
 * hosts that happens in the background, so the app opens at once; its writes
 * wait for it. The person is told when the server turns out to refuse the app.
 *
 * Waits, and rejects with that refusal, where it is likely (someone who may not
 * write the drive), where every write is confirmed by the local node, and where
 * no server is involved.
 */
export async function finishNewApp(
  store: Store,
  drive: string,
  created: LocalFirstApp,
): Promise<void> {
  const { app } = created;

  if (
    store.noServer ||
    store.isUnhostedDrive(drive) ||
    store.requireOnlineWrites ||
    !(await mayWrite(store, drive))
  ) {
    const key = await issueKeptAppKey(store, drive, created.deliver);

    // The app remains usable when handing its identity to the node fails: that
    // stays encrypted here and resumes when the node is reachable.
    try {
      await handOverAppKey(store, { drive, app, ...key });
    } catch (error) {
      store.notifyError(error);
    }

    return;
  }

  giveFirstAppKey(store, drive, created).catch(error => {
    // Anything else, such as a lost connection, is tried again.
    if (!isDefiniteRefusal(error)) {
      console.warn('The new app has no key yet', error);

      return;
    }

    store.notifyError(
      new Error(
        `The server refused the new app, so it is only on this device: ${(error as Error).message}`,
      ),
    );
  });
}

async function mayWrite(store: Store, drive: string): Promise<boolean> {
  const [allowed] = await (
    await store.getResource(drive)
  ).canWrite(store.getAgent()?.subject);

  return allowed;
}

/**
 * Throws when the app is a packaged one that is not running: paused, revoked,
 * a draft, or uninstalled. A server refuses these itself
 * (`installation::resolve`); this is that rule for a drive no server hosts,
 * read again on every request so an open frame stops too. A drive app has no
 * Installation, so nothing to pause.
 */
export async function refuseInactive(
  store: Store,
  { drive, app }: { drive: string; app: string },
): Promise<void> {
  if (store.noServer || !store.isUnhostedDrive(drive)) return;
  const resource = await store.getResource(app);
  // An uninstalled app no longer says what it was.
  if (resource.error) throw resource.error;
  requireActive(resource);

  if (!resource.hasClasses(server.classes.installation)) return;

  // Another tab may have paused it. This page's copy does not hear of that,
  // but the tabs share one database.
  const active = await store.localDriveSubjects(
    drive,
    server.properties.installationStatus,
    'active',
  );

  if (!active.includes(resource.subject)) {
    throw new Error('This app is no longer active, so it does not run.');
  }
}

/** The one that was asked has no agent for the app: an answer, no failure. */
export class NoAppAgentError extends Error {}

/**
 * The agent an app acts as (`atomic:agent:…` or the older `did:ad:agent:…`),
 * as the node that holds its key reports it. Integration-proxy connections
 * are delegated to this agent (ontola/atomic-plugins#54).
 *
 * Apps made with `createApp` have one, and so does an active packaged
 * plugin's Installation (its app agent, made when the Installation is
 * activated). In an unhosted drive the Installation names it itself. Anything
 * else has none, and this says so rather than guessing.
 */
export async function appAgentOf(
  store: Store,
  options: {
    drive: string;
    app: string;
    /** Also name a paused or revoked app's agent, to take rights back from it. */
    evenInactive?: boolean;
  },
): Promise<string> {
  if (!options.evenInactive) await refuseInactive(store, options);

  let info: { agent?: unknown } | null;

  if (store.noServer) {
    info = await noServerHost(store).appAgent(options.drive, options.app);
  } else if (store.isUnhostedDrive(options.drive)) {
    const app = await store.getResource(options.app);
    info = { agent: app.get(server.properties.pluginAgent) };
  } else {
    const agent = store.getAgent();

    if (!agent) throw new Error('Sign in to use integration connections.');
    // Its key may still be on its way. What went wrong with that shows below.
    await appDelivered(store, options).catch(() => undefined);

    const ask = async (): Promise<{ agent?: unknown } | null> => {
      const url = new URL('/app-agent', store.getServerUrl());
      url.searchParams.set('drive', options.drive);
      url.searchParams.set('app', options.app);
      const headers = await signRequest(url.href, agent, {});
      const response = await fetch(url.href, { headers });

      if (!response.ok) {
        throw new Error(
          errorMessageFromResponse(await response.text(), response.status),
        );
      }

      return await response.json();
    };

    info = await ask();

    // A reload held its key up: this device still has it.
    if (
      !info?.agent &&
      (await hasPendingAppKey(store, options)) &&
      (await resumeAppKey(store, options))
    )
      info = await ask();
  }

  if (typeof info?.agent !== 'string' || !info.agent) {
    throw new NoAppAgentError(
      'This app has no identity of its own yet, so it cannot be given an integration connection.',
    );
  }

  return info.agent;
}
