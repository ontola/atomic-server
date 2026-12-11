import { canViewAccess } from '@helpers/extensions/viewPolicy';
import type { NativeAppWrite, Store } from '@tomic/react';
import { HostError, toHostErrorCode } from '@tomic/plugin';
import type { MintedCapability, ProxyHost } from '@helpers/proxyConnections';
import {
  ALL_MEMBERS_CAP,
  parseViewQuery,
  runViewQuery,
  type ViewQuery,
} from '@helpers/extensions/viewQuery';
import { noServerHost } from './noServer';
import { appUploadFile, readViewFile } from './viewFiles';
import { ViewChanges } from '@helpers/extensions/viewApply';
import { parseViewSearch, runViewSearch } from '@helpers/extensions/viewSearch';
import {
  core,
  collections,
  isAtomicIdentifier,
  readConnectionSubjects,
  destinationTablesFor,
  errorMessageFromResponse,
  signRequest,
  subjectsReferToSameResource,
} from '@tomic/react';
import { applyHostFromStore, readSchema, schemaValue } from '@tomic/lib';
import type { ApplyHost, JSONValue } from '@tomic/lib';

/** Authority selected by the mounting host, never supplied by frame messages. */
export interface HostStoreProfile {
  /** Hosted Sync identity lookup must never infer absence from a partial cache. */
  authoritativeQueries?: true;
  /** Native identity checks include retained records so Trash cannot imply absence. */
  retainedIdentityProperties?: readonly string[];
  /** Optional native read boundary; ordinary App reads retain their existing scope. */
  authorizeRead?: (subject: string) => Promise<void>;
  /** False requires proven foreign Drive ancestry; unresolved membership must throw. */
  queryMemberInScope?: (subject: string) => Promise<boolean>;
  context?: Record<string, unknown>;
  /** Optional built-in setup, scoped and guarded by the mounting host. */
  prepareContext?: (
    assertCurrent: () => void,
  ) => Promise<Record<string, unknown>>;
  access: {
    root: string;
    signal?: AbortSignal;
    assertCurrent: () => void;
  };
  execution?: (action: 'start' | 'state' | 'cancel') => Promise<unknown>;
}

export function assertHostProfile(profile?: HostStoreProfile): void {
  profile?.access.signal?.throwIfAborted();
  profile?.access.assertCurrent();
}

/** Only pagination metadata is retained; every child page is read from the server. */
const childQueryPages = new WeakMap<
  HostStoreProfile,
  { key: string; next: number; total?: number; seen: Set<string> }
>();
// Match the frame's existing 200-page, 100-member enumeration bound. Retained
// identity queries still use readConnectionSubjects and its 10,000-member limit.
const MAX_AUTHORITATIVE_CHILDREN = 20_000;

async function readAuthoritativeChildPage(
  store: Store,
  drive: string,
  query: ViewQuery,
  profile: HostStoreProfile,
): Promise<string[] | undefined> {
  const authorize = profile.authorizeRead;
  const inScope = profile.queryMemberInScope;
  const parent = query.value;
  const page = query.page;
  if (
    query.property !== core.properties.parent ||
    profile.retainedIdentityProperties?.includes(core.properties.parent) ||
    parent === undefined ||
    page === undefined ||
    !authorize ||
    !inScope
  )
    return undefined;

  const key = JSON.stringify([
    store.getServerUrl(),
    drive,
    store.normalizeSubject(parent),
    query.pageSize,
  ]);
  const previous = childQueryPages.get(profile);
  // Arbitrary direct page requests retain the complete-query behavior. Only
  // sequential child enumeration can prove that preceding pages were seen.
  if (page !== 0 && (previous?.key !== key || previous.next !== page))
    return undefined;
  const series =
    page === 0 ? { key, next: 0, seen: new Set<string>() } : previous!;
  childQueryPages.set(profile, series);

  const current = () => {
    assertHostProfile(profile);
    if (childQueryPages.get(profile) !== series || series.next !== page)
      throw new Error('The child query changed during pagination');
  };

  const authorizeParent = async () => {
    current();
    await authorize(parent);
    current();
    if ((await inScope(parent)) !== true)
      throw new Error('The query parent Drive could not be proven');
    current();
  };

  try {
    await authorizeParent();
    const url = new URL('/query', store.getServerUrl());
    for (const [name, value] of Object.entries({
      drive,
      property: core.properties.parent,
      value: parent,
      page_size: String(query.pageSize),
      current_page: String(page),
      include_nested: 'false',
    }))
      url.searchParams.set(name, value);
    const result = await store.fetchResourceFromServer(url.href, {
      noWebSocket: true,
      forceOverride: true,
    });
    current();
    if (result.error) throw result.error;
    result.getLoroDoc();
    const total = result.get(collections.properties.totalMembers);
    const members = result.get(collections.properties.members);
    if (
      typeof total !== 'number' ||
      !Number.isSafeInteger(total) ||
      total < 0 ||
      total > MAX_AUTHORITATIVE_CHILDREN ||
      !Array.isArray(members) ||
      members.some(subject => typeof subject !== 'string') ||
      members.length !==
        Math.max(0, Math.min(query.pageSize, total - page * query.pageSize))
    )
      throw new Error('Invalid or incomplete authoritative child query page');
    if (series.total !== undefined && series.total !== total)
      throw new Error('Child query membership changed during pagination');
    const normalized = new Set<string>();

    for (const subject of members as string[]) {
      if (!isAtomicIdentifier(subject)) {
        const member = new URL(subject);
        if (
          member.origin !== new URL(store.getServerUrl()).origin ||
          member.username ||
          member.password ||
          member.hash
        )
          throw new Error('The child query returned another server resource');
      }

      const canonical = store.normalizeSubject(subject);
      if (normalized.has(canonical) || series.seen.has(canonical))
        throw new Error('The child query returned duplicate members');
      normalized.add(canonical);
    }

    const rows = await store.getResources(members as string[]);
    current();
    if (rows.length !== members.length)
      throw new Error('The child query resources could not be loaded');

    const assertParents = () => {
      for (const [index, row] of rows.entries()) {
        if (row.error) throw row.error;
        const actual = row.get(core.properties.parent);
        const stampedDrive = row.get('https://atomicdata.dev/properties/drive');
        if (
          !subjectsReferToSameResource(row.subject, members[index] as string) ||
          typeof actual !== 'string' ||
          !subjectsReferToSameResource(actual, parent) ||
          (stampedDrive !== undefined &&
            (typeof stampedDrive !== 'string' ||
              !subjectsReferToSameResource(stampedDrive, drive)))
        )
          throw new Error(
            'A query member moved outside the requested parent or Drive',
          );
      }
    };

    assertParents();

    for (const subject of members as string[]) {
      if ((await inScope(subject)) !== true)
        throw new Error('The query member Drive could not be proven');
      current();
      await authorize(subject);
      current();
    }

    await authorizeParent();
    assertParents();
    for (const subject of normalized) series.seen.add(subject);
    series.total = total;
    series.next = page + 1;

    return members as string[];
  } catch (error) {
    if (childQueryPages.get(profile) === series)
      childQueryPages.delete(profile);
    throw error;
  }
}

/** Pin the actor and server in addition to the host's source validation. */
export function bindHostProfile(
  store: Store,
  profile: HostStoreProfile,
  signal?: AbortSignal,
): HostStoreProfile {
  const actor = store.getAgent();
  const server = store.getServerUrl();

  return {
    ...profile,
    access: {
      ...profile.access,
      signal:
        signal && profile.access.signal
          ? AbortSignal.any([signal, profile.access.signal])
          : (signal ?? profile.access.signal),
      assertCurrent: () => {
        profile.access.assertCurrent();
        if (store.getAgent() !== actor || store.getServerUrl() !== server)
          throw new Error('This view session is no longer current');
      },
    },
  };
}

/**
 * Answers the data requests an app's view makes.
 *
 * The view runs in a null-origin frame and has no rights of its own, so every
 * read goes through this page's store — which means it sees exactly what the
 * signed-in person sees, no more.
 *
 * Writes are confined to the app's own subtree. "May this app write its own
 * data" needs no permission dialog; "may this app write your calendar" does,
 * and that is a grant (B4) rather than something to wave through here in the
 * meantime.
 */

export interface HostRequest {
  __atomic: true;
  id: number | string;
  op: string;
  subject?: string;
  file?: unknown;
  property?: string;
  value?: string;
  parent?: string;
  isA?: string[];
  propVals?: Record<string, unknown>;
  /** `save`: properties the view removed, sent apart from `propVals`. */
  remove?: string[];
  // `proxyCapability` / `proxyConnections`
  platform?: string;
  connectionId?: string;
  /** The frame's own Ed25519 public key, base64url. */
  publicKey?: string;
  /** `proxyFetch`: the request the frame signed, which this host sends. */
  url?: string;
  method?: string;
  headers?: unknown;
  body?: string;
  /** `call`: the app export to call, and its arguments. */
  interface?: string;
  function?: string;
  args?: unknown;
  /** `getMany`: the subjects to read, in order. Checked, since the frame sends it. */
  subjects?: unknown;
  path?: string;
  query?: unknown;
  ifMatch?: string;
  /** Presentation hint from a built-in worker. It grants no read authority. */
  readProgress?: 'page';
  action?: unknown;
  /** Requests a built-in view's deferred context from its mounting host. */
  prepare?: unknown;
}

/**
 * How many subjects one `getMany` may ask for. Enough for a page of rows in
 * one round trip, and a bound on what a frame can make this page load at once.
 */
export const MAX_GET_MANY = 100;

export interface HostReply {
  id: number | string;
  result?: unknown;
  error?: string;
  /** With `error`, from a failed `call`: the host ABI error code. */
  code?: string;
}

export function isHostRequest(data: unknown): data is HostRequest {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as HostRequest).__atomic === true &&
    (typeof (data as HostRequest).id === 'number' ||
      typeof (data as HostRequest).id === 'string')
  );
}

/**
 * Whether `subject` is the app or something under it.
 *
 * Bounded rather than exhaustive: a cycle in a parent chain would otherwise
 * hang the frame's request, and twelve levels is far deeper than any app's own
 * data goes.
 */
export async function isWithinApp(
  store: Store,
  subject: string,
  app: string,
): Promise<boolean> {
  return canViewAccess(store, subject, { kind: 'app', root: app }, 'write');
}

export async function handleRequest(
  store: Store,
  app: string,
  drive: string,
  request: HostRequest,
  /** The table this app is a view of, when it is being used as one. */
  table?: string,
  /**
   * This app's integration-proxy access, as the signed-in user grants it.
   * Absent where the host cannot (no signed-in agent, or a host without it).
   */
  proxy?: ProxyHost,
  /** This frame's `apply` and `undo` history. */
  changes?: ViewChanges,
  profile?: HostStoreProfile,
): Promise<unknown> {
  assertHostProfile(profile);
  const result = await handleOperation(
    store,
    app,
    drive,
    request,
    table,
    proxy,
    changes,
    profile,
  );
  assertHostProfile(profile);

  return result;
}

// @wc-ignore
async function handleOperation(
  ...args: Parameters<typeof handleRequest>
): Promise<unknown> {
  const [store, app, drive, request, table, proxy, changes, profile] = args;

  switch (request.op) {
    case 'execution': {
      if (!profile?.execution)
        throw new Error('This host cannot manage view execution');
      const { action } = request;
      if (action !== 'start' && action !== 'state' && action !== 'cancel')
        throw new Error('Unknown view execution action');
      const result = await profile.execution(action);
      assertHostProfile(profile);

      return result;
    }

    case 'apply':
      if (!changes) throw new Error('This host cannot apply changes.');

      return await changes.apply(
        (request as unknown as { intents?: unknown }).intents,
      );

    case 'undo':
      if (!changes) throw new Error('This host cannot undo changes.');

      return await changes.undo();

    case 'app':
      return app;

    case 'data': {
      // The table it was pointed at, if any, and its own otherwise. So one
      // app can be its own thing on its own page and a view of someone
      // else's rows on a table tab, without knowing which it is.
      const resource = profile ? undefined : await store.getResource(app);
      const schema = profile ? undefined : await readSchema(store, drive);
      const value =
        resource && schema
          ? await schemaValue(store, schema, resource, 'app-data')
          : undefined;
      const own = typeof value === 'string' && value ? value : undefined;
      const subject = table ?? own;

      if (!subject) return undefined;

      // The row class comes off the table rather than the app: a table already
      // names what its rows are, and duplicating that on the app would be two
      // places to disagree.
      const tableResource = await store.getResource(subject);
      // A table an importer's Set up created together with others (a
      // manifest `destination.tables`): its siblings, by the keys the
      // manifest declared, so a view of transactions can find statements.
      const tables = profile
        ? undefined
        : await destinationTablesFor(store, drive, subject);

      return {
        table: subject,
        rowClass: tableResource.get(core.properties.classtype) as
          | string
          | undefined,
        ...(tables ? { tables } : {}),
      };
    }

    case 'get':
      return readForApp(store, required(request.subject, 'subject'), profile);

    case 'readFile': {
      const actor = store.getAgent();
      const server = store.getServerUrl();

      const current = () => {
        if (store.getAgent() !== actor || store.getServerUrl() !== server)
          throw new Error('This view session is no longer current');
      };

      return readViewFile(store, required(request.subject, 'subject'), current);
    }

    case 'uploadFile': {
      const file = appUploadFile(request.file);
      if (!store.getAgent()) throw new Error('Sign in before uploading a file');
      const [subject] = await store.uploadFiles([file], app);
      if (!subject) throw new Error('The upload did not create a file');

      return subject;
    }

    // Many `get`s in one round trip: each subject is read exactly as `get`
    // reads it, through this person's store, so it sees what they see and
    // their own writes. One that cannot be read is reported in its place
    // rather than failing the rest.
    case 'getMany': {
      const subjects = request.subjects;

      if (
        !Array.isArray(subjects) ||
        !subjects.every(s => typeof s === 'string' && s !== '')
      )
        throw new Error('getMany takes an array of subjects');

      if (subjects.length > MAX_GET_MANY)
        throw new Error(
          `getMany reads at most ${MAX_GET_MANY} subjects at a time; ask in batches`,
        );

      return Promise.all(
        (subjects as string[]).map(async subject => {
          try {
            const { propVals, ...rest } = await readForApp(
              store,
              subject,
              profile,
            );

            return { ...rest, props: propVals, loading: false };
          } catch (e) {
            return { subject, error: (e as Error).message };
          }
        }),
      );
    }

    case 'query': {
      const query = parseViewQuery(
        request as unknown as Record<string, unknown>,
      );

      if (profile?.authoritativeQueries) {
        if (store.noServer)
          throw new Error('A hosted identity query requires the server');
        if (
          !query.property ||
          query.value === undefined ||
          query.filters.length ||
          query.sortBy ||
          query.sortDesc
        )
          throw new Error(
            'This hosted identity query requires an unsorted property and value',
          );
        const children = await readAuthoritativeChildPage(
          store,
          drive,
          query,
          profile,
        );
        if (children !== undefined) return children;
        const subjects = await readConnectionSubjects(
          {
            getServerUrl: () => store.getServerUrl(),
            fetchResourceFromServer: async (...fetchArgs) => {
              assertHostProfile(profile);
              const result = await store.fetchResourceFromServer(...fetchArgs);
              assertHostProfile(profile);

              return result;
            },
          },
          drive,
          query.property,
          query.value,
          profile.retainedIdentityProperties?.includes(query.property)
            ? { includeTrashed: true }
            : undefined,
        );
        assertHostProfile(profile);
        const scoped: string[] = [];

        for (const subject of subjects) {
          assertHostProfile(profile);
          const included = profile.queryMemberInScope
            ? await profile.queryMemberInScope(subject)
            : true;
          assertHostProfile(profile);
          if (typeof included !== 'boolean')
            throw new Error('The query member Drive could not be proven');
          if (included) scoped.push(subject);
        }

        const start = (query.page ?? 0) * query.pageSize;

        return scoped.slice(
          start,
          query.page === undefined ? ALL_MEMBERS_CAP : start + query.pageSize,
        );
      }

      // A collection, not `search`. Search drops `filters` whenever it falls
      // back to the local index — property-value constraints need the
      // server's — so an app asking for its own children quietly received the
      // whole drive. Wrong, and a far bigger answer than it asked for.
      return await runViewQuery(store, query, profile ? drive : undefined);
    }

    case 'search':
      if (profile?.authorizeRead)
        throw new Error('This Drive-scoped view does not support search');

      return await runViewSearch(
        store,
        parseViewSearch(request as unknown as Record<string, unknown>),
      );

    case 'context': {
      let prepared: Record<string, unknown> | undefined;

      if (request.prepare !== undefined) {
        if (request.prepare !== true || !profile?.prepareContext)
          throw new Error('This view cannot prepare additional context');
        prepared = await profile.prepareContext(() =>
          assertHostProfile(profile),
        );
      }

      return {
        ...profile?.context,
        ...prepared,
        subject: table ?? app,
        agent: store.getAgent()?.subject,
      };
    }

    case 'create': {
      // Defaulting the parent to the app is not a convenience: it is the one
      // place a view may always write, so it is the only sensible default.
      const parent = request.parent ?? profile?.access.root ?? app;

      await authorizeViewWrite(store, parent, app, profile);

      const { subject } = await writeAsApp(
        store,
        drive,
        app,
        {
          op: 'create',
          parent,
          isA: request.isA ?? [],
          propVals: request.propVals ?? {},
        },
        profile,
      );

      const created = await store.getResource(subject);

      return { subject, title: created.title, propVals: created.getPropVals() };
    }

    case 'save': {
      const subject = required(request.subject, 'subject');

      await authorizeViewWrite(store, subject, app, profile);

      // `save` on the server only sets, so a property the view removed goes
      // as its own write. Without this, `resource.remove(p).save()` left `p`
      // in place while the view believed it gone. Removed first: if the
      // save then fails, a retry sees the property already gone rather than
      // a value the view thinks it no longer owns.
      const removed = (request.remove ?? []).filter(
        (p): p is string => typeof p === 'string' && p !== '',
      );

      if (removed.length) {
        await writeAsApp(
          store,
          drive,
          app,
          {
            op: 'remove',
            subject,
            properties: removed,
          },
          profile,
        );
      }

      await writeAsApp(
        store,
        drive,
        app,
        {
          op: 'save',
          subject,
          propVals: request.propVals ?? {},
        },
        profile,
      );
      if (!profile) await refresh(store, subject);

      return { subject };
    }

    case 'destroy': {
      const subject = required(request.subject, 'subject');

      await authorizeViewWrite(store, subject, app, profile);
      await destroyAsApp(store, drive, app, subject, profile);

      return { subject };
    }

    // The frame names a connection and brings its own public key; the user
    // signs a capability bound to that key, for that connection only, after
    // the page has checked the connection is delegated to this app. The frame
    // then calls the proxy itself. Nothing here is a credential on its own:
    // every request must also be signed with the frame's key.
    case 'proxyCapability': {
      if (!proxy)
        throw new Error('This host cannot reach the integration proxy.');

      const minted = await proxy.capability({
        platform: required(request.platform, 'platform'),
        connectionId: required(request.connectionId, 'connectionId'),
        publicKey: required(request.publicKey, 'publicKey'),
      });
      rememberCapability(mintedKey(store, proxy, app), minted);

      return minted;
    }

    // The frame's CSP allows no network, so the signed request it built is
    // sent from here. Only to the proxy this host is configured for, and only
    // for a connection this page minted this app a capability for: that is
    // where it was checked that the connection is the user's and delegated to
    // this app.
    case 'proxyFetch': {
      if (!proxy)
        throw new Error('This host cannot reach the integration proxy.');

      if (proxy.request) {
        const response = await proxy.request(request, profile?.access.signal);
        assertHostProfile(profile);

        return response;
      }

      return await proxyFetch(
        proxy.origin,
        request,
        mintedCapabilities.get(mintedKey(store, proxy, app)) ?? [],
      );
    }

    // Another app's export, over the same signed route as MCP uses. The
    // app must be a readable resource here, like any read it makes.
    case 'call':
      await canViewAccess(store, app, { kind: 'app', root: app }, 'read');

      return await callExport(
        store,
        drive,
        required(request.interface, 'interface'),
        required(request.function, 'function'),
        request.args,
      );

    case 'proxyConnections':
      return proxy
        ? await proxy.connections(required(request.platform, 'platform'))
        : [];

    // Subscriptions are wired by the caller, which owns the frame it has to
    // post back to.
    case 'subscribe':
    case 'unsubscribe':
      return true;

    default:
      throw new Error(
        `This app asked for something the host does not do: ${request.op}`,
      );
  }
}

/** One resource, as this person's store has it. What `get` answers. */
async function readForApp(
  store: Store,
  subject: string,
  profile?: HostStoreProfile,
) {
  assertHostProfile(profile);
  await profile?.authorizeRead?.(subject);
  assertHostProfile(profile);
  const resource = await store.getResource(subject);
  assertHostProfile(profile);
  if (resource.error) throw resource.error;
  // A delayed resource read must not outlive a move outside the selected Drive.
  await profile?.authorizeRead?.(resource.subject);
  assertHostProfile(profile);

  return {
    subject: resource.subject,
    title: resource.title,
    propVals: resource.getPropVals(),
  };
}

/**
 * `store.apply` and `store.undo` for one app frame: written as the app, and
 * only under the app, like every other write it makes.
 */
export function appChanges(
  store: Store,
  drive: string,
  app: string,
  profile?: HostStoreProfile,
): ViewChanges {
  if (profile)
    return new ViewChanges(store, {
      authorize: subject => authorizeViewWrite(store, subject, app, profile),
      writes: userViewWrites(store, profile),
    });

  return new ViewChanges(store, {
    authorize: subject => refuseOutsideApp(store, subject, app),
    writes: {
      create: async ({ parent, isA, propVals }) => {
        const { subject } = await writeAsApp(store, drive, app, {
          op: 'create',
          parent,
          isA,
          propVals,
        });
        // Into this store, so a query right after already lists it.
        await refresh(store, subject);

        return subject;
      },
      set: async (subject, propVals) => {
        await writeAsApp(store, drive, app, { op: 'save', subject, propVals });
        await refresh(store, subject);
      },
      remove: async (subject, properties) => {
        await writeAsApp(store, drive, app, {
          op: 'remove',
          subject,
          properties,
        });
        await refresh(store, subject);
      },
      destroy: subject => destroyAsApp(store, drive, app, subject),
    },
  });
}

/**
 * Asks the server to perform a write as the app (or, in a page with no
 * server, the device's host, which holds the app's key).
 *
 * Not done in the page, because a commit is signed by whoever's key is here —
 * the user's. A write signed by the person is authored by the person and
 * bounded by what the person may reach, which makes this file's rules the only
 * thing standing between a third-party app and the whole drive. The server
 * holds the app's key, so it can sign as the app and let the ordinary rights
 * walk decide.
 *
 * The frame is never given that key: a secret in a null-origin iframe is
 * extractable and never expires.
 */
async function writeAsApp(
  store: Store,
  drive: string,
  app: string,
  request: NativeAppWrite,
  profile?: HostStoreProfile,
): Promise<{ subject: string }> {
  if (profile) {
    const writes = userViewWrites(store, profile);

    switch (request.op) {
      case 'create':
        return {
          subject: await writes.create({
            parent: request.parent ?? profile.access.root,
            isA: request.isA ?? [],
            propVals: (request.propVals ?? {}) as Record<string, JSONValue>,
          }),
        };
      case 'save':
        await writes.set(
          required(request.subject, 'subject'),
          (request.propVals ?? {}) as Record<string, JSONValue>,
        );
        break;
      case 'remove':
        await writes.remove(
          required(request.subject, 'subject'),
          request.properties ?? [],
        );
        break;
      case 'destroy':
        await writes.destroy(required(request.subject, 'subject'));
    }

    return { subject: required(request.subject, 'subject') };
  }

  // No server: the device's host holds the app's key and signs the write.
  if (store.noServer) {
    return await noServerHost(store).appWrite(drive, app, request);
  }

  // An unhosted drive has no node to hold the app's key
  // or take its writes. The person's own agent signs them here; the callers
  // above have already confined the write to the app's subtree.
  if (store.isUnhostedDrive(drive)) {
    return await writeOnDevice(store, request);
  }

  const agent = store.getAgent();

  if (!agent) throw new Error('Sign in to use this app');

  const url = `${store.getServerUrl()}/app-write`;
  const payload = JSON.stringify({ drive, app, ...request });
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
    throw new Error(
      errorMessageFromResponse(await response.text(), response.status),
    );
  }

  return (await response.json()) as { subject: string };
}

/** `writeAsApp` for an unhosted drive: the store saves it into the device's database. */
async function writeOnDevice(
  store: Store,
  request: NativeAppWrite,
): Promise<{ subject: string }> {
  if (request.op === 'create') {
    const resource = await store.newResource({
      parent: request.parent,
      isA: request.isA,
    });

    for (const [property, value] of Object.entries(request.propVals ?? {})) {
      await resource.set(property, value as never);
    }

    await resource.save();

    return { subject: resource.subject };
  }

  const subject = required(request.subject, 'subject');
  const resource = await store.getResource(subject);

  if (resource.error) throw resource.error;

  if (request.op === 'destroy') {
    await resource.destroy();

    return { subject };
  }

  if (request.op === 'remove') {
    for (const property of request.properties ?? []) {
      resource.remove(property);
    }
  } else {
    for (const [property, value] of Object.entries(request.propVals ?? {})) {
      await resource.set(property, value as never);
    }
  }

  await resource.save();

  return { subject };
}

/**
 * Destroys as the app, then forgets the resource here too.
 *
 * Like `refresh`: the write bypassed this store, so its copy (and the local
 * database's, which answers queries) still held the resource, and a query
 * right after listed what the app had just deleted.
 */
async function destroyAsApp(
  store: Store,
  drive: string,
  app: string,
  subject: string,
  profile?: HostStoreProfile,
): Promise<void> {
  await writeAsApp(store, drive, app, { op: 'destroy', subject }, profile);
  store.removeResource(subject);
}

export async function authorizeViewWrite(
  store: Store,
  subject: string,
  app: string,
  profile?: HostStoreProfile,
): Promise<void> {
  if (!profile) return refuseOutsideApp(store, subject, app);
  assertHostProfile(profile);
  if (!(await isWithinApp(store, subject, profile.access.root)))
    throw new Error(
      'This view may only write its selected resource and children',
    );
  const resource = await store.getResource(subject);
  if (resource.error) throw resource.error;
  const [canWrite] = await resource.canWrite(store.getAgent()?.subject);
  assertHostProfile(profile);
  if (!canWrite) throw new Error('Write access to this resource is required');
}

/** Scope policy for the shared user Store writer. No second CRUD adapter. */
function userViewWrites(store: Store, profile: HostStoreProfile): ApplyHost {
  const authorize = (subject: string) =>
    authorizeViewWrite(store, subject, profile.access.root, profile);

  const parentOf = async (values: Record<string, JSONValue>) => {
    const parent = values[core.properties.parent];

    if (parent !== undefined) {
      if (typeof parent !== 'string')
        throw new Error('A parent must be a resource');
      await authorize(parent);
    }
  };

  return applyHostFromStore(store, {
    assertCurrent: write => {
      assertHostProfile(profile);
      if (!write) return;
      assertCachedWriteScope(
        store,
        write.op === 'create' ? write.parent : write.subject,
        profile.access.root,
      );

      if (write.op === 'set' || write.op === 'create') {
        const parent = write.propVals[core.properties.parent];
        if (typeof parent === 'string')
          assertCachedWriteScope(
            store,
            parent,
            profile.access.root,
            write.op === 'set' ? write.subject : undefined,
          );
      }
    },
    authorize: async write => {
      if (write.op === 'create') {
        await authorize(write.parent);
        await parentOf(write.propVals);
        if (
          write.propVals[core.properties.parent] !== undefined &&
          write.propVals[core.properties.parent] !== write.parent
        )
          throw new Error(
            'The resource parent must match its selected destination',
          );

        return;
      }

      await authorize(write.subject);

      if (write.op === 'set') {
        if (
          write.subject === profile.access.root &&
          write.propVals[core.properties.parent] !== undefined
        )
          throw new Error('This view cannot move its selected root');
        await parentOf(write.propVals);
      }

      if (
        write.op === 'remove' &&
        write.properties.includes(core.properties.parent)
      )
        throw new Error('This view cannot remove the resource parent');
    },
  });
}

/** Authorization loaded these ancestors. Recheck synchronously after awaited
 * metadata reads, so a moved row cannot receive a delayed write at its old root. */
function assertCachedWriteScope(
  store: Store,
  subject: string,
  root: string,
  forbiddenAncestor?: string,
) {
  const seen = new Set<string>();
  let current: string | undefined = subject;

  for (let depth = 0; current && depth < 12; depth++) {
    if (current === forbiddenAncestor) break;
    if (current === root) return;
    if (seen.has(current)) break;
    seen.add(current);
    const resource = store.resources.get(store.normalizeSubject(current));
    if (!resource || resource.error) break;
    const parent = resource.get(core.properties.parent);
    current = typeof parent === 'string' ? parent : undefined;
  }

  throw new Error(
    'This view may only write its selected resource and children',
  );
}

/**
 * Pulls the server's copy of a resource the app just wrote into this page's
 * store.
 *
 * The write went through `/app-write`, not through this store, so the copy
 * cached here is the one from before it. The next `get` from the view read
 * that stale copy: an app that compares what it imports with what is stored
 * saw its own last write as missing and wrote it again. Best effort: the
 * write already succeeded, so a failed refresh is not the view's error.
 */
async function refresh(store: Store, subject: string): Promise<void> {
  // A write on this device went through this store already.
  if (store.isUnhostedSubject(subject)) return;

  // Replace rather than merge: a merge keeps properties the write removed.
  // `applyIncoming` still refuses to clobber unsaved local edits.
  await store
    .fetchResourceFromServer?.(subject, { forceOverride: true })
    .catch(() => undefined);
}

/**
 * The app's subtree, checked here as well as on the server.
 *
 * Not the authority: what an app may write is what its agent's DID is on, and
 * the rights walk decides that when the commit lands. This is the same answer
 * arrived at early, so a refusal reaches the app as an error it can show
 * rather than as a commit rejected after the fact.
 */
async function refuseOutsideApp(
  store: Store,
  subject: string,
  app: string,
): Promise<void> {
  if (await isWithinApp(store, subject, app)) return;

  throw new Error(
    'This app may only write its own data. Writing here needs rights its key does not have.',
  );
}

function required(value: string | undefined, name: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${name} is required`);
  }

  return value;
}

const PROXY_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const PROXY_RESPONSE_HEADERS = ['link', 'retry-after', 'etag', 'content-type'];
const PROXY_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'if-match',
  // A key grant the page minted with the capability; the proxy needs it to
  // open the connection's credential (ontola/atomic-plugins#730).
  'x-connection-key',
];
const PROXY_MAX_BODY = 10 * 1024 * 1024;
const PROXY_TIMEOUT = 30_000;

/** The export effects a frame may call, until approval UI exists. */
export const FRAME_EFFECTS = ['read'];

/**
 * `POST /host/call` as the signed-in person. The server bounds the app by this
 * person's rights, so the frame gets no more than they could do themselves.
 */
async function callExport(
  store: Store,
  drive: string,
  iface: string,
  fn: string,
  args: unknown,
): Promise<unknown> {
  // Another app's export runs on a node; the device host has none to ask.
  if (store.noServer)
    throw new HostError('unsupported', 'Calling another app needs a server');

  const agent = store.getAgent();

  if (!agent) throw new Error('Sign in to call an app');

  if (args !== undefined && (typeof args !== 'object' || args === null))
    throw new Error('call arguments are an object');

  const url = `${store.getServerUrl()}/host/call`;
  const payload = JSON.stringify({
    drive,
    interface: iface,
    function: fn,
    args: args ?? {},
    // Until the host can ask the person to approve a write, an external
    // effect or a dialog on a frame's behalf, a frame may only read. The
    // frame cannot set this: it has no network, and `request` is not read.
    allowEffects: FRAME_EFFECTS,
  });
  // Version 2: the signature covers the method and exactly this body.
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
  const text = await response.text();
  let body: {
    result?: unknown;
    error?: { code?: unknown; message?: unknown };
  } = {};

  try {
    body = JSON.parse(text);
  } catch {
    // Not ours (a proxy's error page, say): reported below.
  }

  if (response.ok && 'result' in body) return body.result;

  if (body.error) {
    throw new HostError(
      toHostErrorCode(body.error.code),
      String(body.error.message ?? `Call failed (${response.status})`),
    );
  }

  throw new HostError(
    'internal',
    errorMessageFromResponse(text, response.status),
  );
}

/**
 * The capabilities this page minted, per signed-in user, proxy and app. A
 * frame's request is only sent with one of these. Expired ones are dropped at
 * the next mint; until then the proxy refuses them, which is how the frame
 * learns to ask for a new one.
 */
const mintedCapabilities = new Map<string, MintedCapability[]>();

function mintedKey(store: Store, proxy: ProxyHost, app: string): string {
  return JSON.stringify([store.getAgent()?.subject, proxy.origin, app]);
}

/** The `Authorization` value a request with this capability carries. */
const authorizationOf = (minted: MintedCapability) =>
  /* @wc-ignore */ `Capability ${minted.capability}`;

const stillRuns = (minted: MintedCapability) => minted.exp * 1000 > Date.now();

function rememberCapability(key: string, minted: MintedCapability): void {
  mintedCapabilities.set(key, [
    ...(mintedCapabilities.get(key) ?? []).filter(stillRuns),
    minted,
  ]);
}

/**
 * Send a frame's signed proxy request, if it stays within the proxy and
 * within a connection this page minted the app a capability for.
 */
async function proxyFetch(
  origin: string,
  request: HostRequest,
  minted: MintedCapability[],
): Promise<{ status: number; headers: Record<string, string>; text: string }> {
  const method = String(request.method ?? '').toUpperCase();

  if (!PROXY_METHODS.includes(method)) throw new Error('Invalid proxy method');

  if (request.body !== undefined && typeof request.body !== 'string')
    throw new Error('A proxy request body is JSON text');

  if (request.body !== undefined && method === 'GET')
    throw new Error('A GET proxy request has no body');

  let url: URL;

  try {
    url = new URL(required(request.url, 'url'));
  } catch {
    throw new Error('Invalid proxy URL');
  }

  if (
    url.origin !== new URL(origin).origin ||
    !url.pathname.startsWith('/proxy/')
  )
    throw new Error('The frame may only call the integration proxy');

  const headers = new Headers();
  const given = request.headers;

  if (typeof given !== 'object' || given === null || Array.isArray(given))
    throw new Error('Invalid proxy headers');

  for (const [name, value] of Object.entries(given)) {
    const lower = name.toLowerCase();

    if (
      typeof value !== 'string' ||
      !(PROXY_REQUEST_HEADERS.includes(lower) || lower.startsWith('x-atomic-'))
    )
      throw new Error(`Proxy header not allowed: ${name}`);

    headers.set(lower, value);
  }

  // `/proxy/<connection>/<platform>/…`: the capability the frame names must
  // be one this page minted for exactly that connection.
  const [, , connection = '', platform] = url.pathname.split('/');
  let connectionId = '';

  try {
    connectionId = decodeURIComponent(connection);
  } catch {
    // Not a connection id; refused below.
  }

  const capability = minted.find(
    candidate =>
      candidate.connectionId === connectionId &&
      candidate.platform === platform &&
      headers.get('authorization') === authorizationOf(candidate),
  );

  if (!connectionId || !capability)
    throw new Error('This app has no access to that connection');

  // The credentials are the host's own copies, whatever the frame sent.
  headers.set('authorization', authorizationOf(capability));
  headers.set('x-connection-key', capability.connectionKey);

  const response = await fetch(url.href, {
    method,
    body: request.body,
    headers,
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(PROXY_TIMEOUT),
  });

  const text = await limitedText(response);
  const out: Record<string, string> = {};

  for (const name of PROXY_RESPONSE_HEADERS) {
    const value = response.headers.get(name);

    if (value !== null) out[name] = value;
  }

  return { status: response.status, headers: out, text };
}

async function limitedText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      size += value.byteLength;

      if (size > PROXY_MAX_BODY)
        throw new Error('Proxy response exceeds 10 MB');
      text += decoder.decode(value, { stream: true });
    }

    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
