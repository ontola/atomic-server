import {
  core,
  deviceReleaseSource,
  errorMessageFromResponse,
  isAtomicIdentifier,
  nativeHostOf,
  server,
  signRequest,
  type NativeClientDb,
  type NativeLookup,
  type Store,
} from '@tomic/react';
import { appSourceOf, readSchema, schemaValue } from '@tomic/lib';
import appFrameUrl from 'virtual:app-frame-url';
import VIEW_CLIENT_SOURCE from './viewClient.js?raw';
import { appFrameDocument, newFrameNonce } from './appFrameDocument';
import { hashAppCode } from './openedApps';
import { framesComeFromPage } from '@helpers/extensions/frameSource';

/**
 * How long after asking for a token its frame may still be loaded: a little
 * less than the server's `TTL_MS` in `view_token.rs`.
 */
const TOKEN_MS = 4 * 60_000;

/** One exact version of an app's code, and the frame that runs it. */
export interface AppCode {
  /** Of the code the frame will run. An older server does not send it. */
  hash?: string;
  /**
   * The resource that holds the code, or for a package on a server the
   * Installation, which pins it by hash.
   */
  resource: string;
  /** The same for a drive app, whose code can change while it runs. */
  script?: string;
  src?: string;
  srcDoc?: string;
  /** The code itself, when `src` is this build's own frame, which waits for it. */
  source?: string;
  /** When `src` stops loading (ms, this device's clock). */
  expiresAt?: number;
}

/** Why there is nothing to run. */
export type NoAppCode = {
  problem: string | null;
  /** Why the host app could not bring a part that is not on this device. */
  missing?: NativeLookup;
};

/**
 * Finds the code of `app` as it is now, without running any of it. A `problem`
 * of null means that the app has no entry point, unless a part is `missing`.
 */
export async function loadAppCode(
  store: Store,
  app: string,
  drive: string,
  /** The store client a frame that comes with its code gets. */
  client = VIEW_CLIENT_SOURCE,
): Promise<AppCode | NoAppCode> {
  const code = await findAppCode(store, app, drive, client);
  const host = nativeHostOf(store);
  if (!host || !('problem' in code)) return code;

  // A device can hold only part of a drive, and the page asks no server for
  // what it misses. The host app does.
  const missing = await bringParts(store, host, app, drive).catch(
    () => undefined,
  );
  const retried = await findAppCode(store, app, drive, client);

  return missing && 'problem' in retried ? { ...retried, missing } : retried;
}

/**
 * Has the host app look for what it takes to find an app's code: the
 * definitions of its properties, its script, and the definitions of the
 * properties of that. Returns why a part stayed away.
 */
async function bringParts(
  store: Store,
  host: NativeClientDb,
  app: string,
  drive: string,
): Promise<NativeLookup | undefined> {
  let missing: NativeLookup | undefined;

  /** Whether it makes sense to ask for more. */
  const bring = async (subjects: string[]): Promise<boolean> => {
    // One by one: without a connection each of them can take a timeout.
    for (const subject of subjects) {
      const lookup = await host.fetchMissing(subject, drive);

      if (lookup === 'found') {
        // Replaces the "not found" that the first try left in the store.
        await store.fetchResourceFromServer(subject).catch(() => undefined);
      } else if (lookup) {
        missing = lookup;
      }

      if (lookup === 'unreachable' || lookup === 'noServer') return false;
    }

    return true;
  };

  const definitionsOf = async (subject: string) =>
    Object.keys((await store.getResource(subject)).getPropVals()).filter(
      isAtomicIdentifier,
    );

  // An Installation is its own entry point: it lacks none of these parts.
  if ((await entrypointOf(store, app, drive)) === app) return undefined;

  if (!(await bring(await definitionsOf(app)))) return missing;

  const entrypoint = await entrypointOf(store, app, drive);

  if (entrypoint && (await bring([entrypoint])))
    await bring(await definitionsOf(entrypoint));

  return missing;
}

async function findAppCode(
  store: Store,
  app: string,
  drive: string,
  client: string,
): Promise<AppCode | NoAppCode> {
  const entrypoint = await entrypointOf(store, app, drive).catch(e => {
    console.warn(/* @wc-ignore */ 'Could not read the entry point of', app, e);

    return undefined;
  });
  if (!entrypoint) return { problem: null };

  try {
    // A drive app's source is an ordinary property that this device already
    // has, so it runs from there: asking the server would download it again
    // on every visit. A packaged one's code comes from the server, except on
    // a drive that no server holds.
    return entrypoint !== app || store.noServer || store.isUnhostedDrive(drive)
      ? await localCode(store, app, drive, entrypoint, client)
      : await servedCode(store, drive, entrypoint);
  } catch (e) {
    return { problem: (e as Error).message };
  }
}

/**
 * Which plugin renders `app`. Resolved here rather than by each caller: a
 * table tab and an app page both need it, and two copies would drift.
 */
export async function entrypointOf(
  store: Store,
  app: string,
  drive: string,
): Promise<string | undefined> {
  const schema = await readSchema(store, drive);
  const resource = await store.getResource(app);

  // A packaged plugin's Installation is its own entry point: its code is
  // the `ui.js` of the Release it pins, which every Installation of that
  // Release shares, instead of a source string copied into the drive.
  const classes = resource.get(core.properties.isA);
  if (Array.isArray(classes) && classes.includes(server.classes.installation))
    return app;

  const value = await schemaValue(store, schema, resource, 'entrypoint');

  return typeof value === 'string' ? value : undefined;
}

async function localCode(
  store: Store,
  app: string,
  drive: string,
  entrypoint: string,
  client: string,
): Promise<AppCode | NoAppCode> {
  // An Installation's code is on its Release, a drive app's on its script.
  const packaged = entrypoint === app;
  const source = packaged
    ? await deviceReleaseSource(store, app)
    : await appSourceOf(store, drive, entrypoint);

  if (source === undefined) {
    return {
      problem:
        /* @wc-ignore */ 'This app has no source, so there is nothing to run.',
    };
  }

  const release = packaged
    ? (await store.getResource(app)).get(server.properties.release)
    : undefined;
  const code = {
    hash: hashAppCode(source),
    resource: typeof release === 'string' ? release : entrypoint,
    script: packaged ? undefined : entrypoint,
  };

  if (!store.noServer) return { ...code, source, src: appFrameUrl };

  return {
    ...code,
    srcDoc: appFrameDocument({
      source,
      client,
      nonce: newFrameNonce(),
    }),
  };
}

/**
 * Asks the server for a token, which admits only the code it had then. The
 * frame loads that code itself when the page is of the same origin; otherwise
 * the page gets it and gives it to a frame of its own.
 */
async function servedCode(
  store: Store,
  drive: string,
  plugin: string,
): Promise<AppCode | NoAppCode> {
  const agent = store.getAgent();

  if (!agent) return { problem: 'Sign in to open this app.' };

  const expiresAt = Date.now() + TOKEN_MS;
  const url = `${store.getServerUrl()}/plugin-view-token`;
  const payload = JSON.stringify({ drive, plugin });
  const headers = await signRequest(
    url,
    agent,
    {},
    { method: 'POST', body: payload },
  );
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: payload,
  });

  if (!response.ok) {
    return {
      problem: errorMessageFromResponse(await response.text(), response.status),
    };
  }

  const { token, codeHash } = (await response.json()) as {
    token: string;
    codeHash?: unknown;
  };
  const known = typeof codeHash === 'string' && codeHash ? codeHash : undefined;

  if (framesComeFromPage(store.getServerUrl())) {
    const query = new URLSearchParams({ drive, plugin, token, format: 'js' });

    return fetchedCode(
      `${store.getServerUrl()}/plugin-ui?${query.toString()}`,
      plugin,
      known,
    );
  }

  const query = new URLSearchParams({
    drive,
    plugin,
    token,
    format: 'html',
    // Ask for the shell that talks over a private port. A server that
    // predates it ignores this and serves the window shell.
    transport: 'port',
  });

  return {
    hash: known,
    resource: plugin,
    src: `${store.getServerUrl()}/plugin-ui?${query.toString()}`,
    expiresAt,
  };
}

/** The code at `url`, which has the token in it, for a frame of this build. */
async function fetchedCode(
  url: string,
  plugin: string,
  expected: string | undefined,
): Promise<AppCode | NoAppCode> {
  const response = await fetch(url);

  if (!response.ok) {
    return {
      problem: errorMessageFromResponse(await response.text(), response.status),
    };
  }

  // Hashed as bytes, as the server does: decoding drops a byte order mark.
  const bytes = new Uint8Array(await response.arrayBuffer());
  const hash = hashAppCode(bytes);

  // The server no longer has the code that the token is for.
  if (expected && hash !== expected)
    return { problem: 'This app was just changed. Reload to open it.' };

  return {
    hash,
    resource: plugin,
    source: new TextDecoder().decode(bytes),
    src: appFrameUrl,
  };
}
