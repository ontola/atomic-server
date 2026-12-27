import { sameAgentKey } from '@helpers/verifyAgentSecret';
import {
  canViewAccess,
  INSTALLED,
  namesAgent,
  RIGHTS,
  type ViewPolicy,
} from '@helpers/extensions/viewPolicy';
import {
  server,
  type NativeAppWrite,
  type Resource,
  type Store,
} from '@tomic/react';
import { HostError, toHostErrorCode } from '@tomic/plugin';
import {
  isPlatformId,
  type MintedCapability,
  type ProxyHost,
} from '@helpers/proxyConnections';
import {
  parseViewQuery,
  runViewQuery,
  type ViewQuery,
} from '@helpers/extensions/viewQuery';
import {
  AppReads,
  isReadableById,
  type AppPlace,
  type ReadConsent,
} from './appReads';
import {
  datatypeMistake,
  OUTSIDE_APP_MESSAGE,
  ownRightsMistake,
  propertyMistake,
  selectMistake,
} from './checkAnswers.js';
import { idsLookedUp, otherServersFor, readerWithin } from './otherServers';
import { storedValues } from '@helpers/extensions/computedValues';
import { noServerHost } from './noServer';
import { appAgentOf, refuseInactive } from './appAgent';
import { appDelivered, giveMissingAppKey } from './missingAppKey';
import { appUploadFile, readViewFile } from './viewFiles';
import { ViewChanges } from '@helpers/extensions/viewApply';
import { isOnDevice, tableAgentOf } from './appTableAccess';
import {
  catalogProperty,
  sameSubject,
  type TableQuestions,
} from './tableQuestions';
import { withCreatedBy } from '@helpers/extensions/createdBy';
import { parseViewSearch, runViewSearch } from '@helpers/extensions/viewSearch';
import {
  checkResourceConstraints,
  core,
  dataBrowser,
  destinationTablesFor,
  errorMessageFromResponse,
  getEffectiveConstraint,
  signRequest,
  StoreEvents,
  validateDatatype,
  type AtomicValue,
  type PlannedChange,
} from '@tomic/react';
import { appTableKey, readSchema, schemaValue } from '@tomic/lib';
import { findOwningDrive } from '@tomic/resource-ui/helpers/owningDrive';

/**
 * Answers the data requests an app's view makes.
 *
 * The view runs in a null-origin frame and has no rights of its own, so every
 * read goes through this page's store. That store can read everything the
 * signed-in person can, so what the app may see of it is decided here, by
 * `AppReads`: its own subtree, what it was opened on, and what the person
 * allows when they are asked.
 *
 * Writes are confined to the app's own subtree, and to the rows of a table
 * whose rights name the app's agent. The first write to a row there asks the
 * person (`TableQuestions`).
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
  /** `setMarkdown`: the new body of `subject`. */
  markdown?: unknown;
  /** `setMarkdown`: write only over the body `readMarkdown` gave this for. */
  ifVersion?: unknown;
  /** `importFile`: what to call the File, and its type, if the app knows. */
  filename?: unknown;
  mimeType?: unknown;
  // `proxyCapability` / `proxyConnections`
  platform?: string;
  connectionId?: string;
  /** The frame's own Ed25519 public key, base64url. */
  publicKey?: string;
  /**
   * `proxyFetch`: the request the frame signed, which this host sends.
   * `importFile`: the https URL the drive's node downloads.
   */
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
  /** `get`, `getMany`: refuse what the app may not read, without asking the person. */
  unasked?: unknown;
  /** `execution`: what to do. */
  action?: string;
  ttlMs?: unknown;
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
 * Whether the app may write `subject`: it is the app or something under it,
 * or (given the app's `drive`) a resource whose rights, or an ancestor's,
 * name the app's own agent. The second is how a person lets an app write a
 * table outside its subtree: by saying yes when it asks, or by adding the app
 * as a tab there.
 *
 * Bounded rather than exhaustive: a cycle in a parent chain would otherwise
 * hang the frame's request, and twelve levels is far deeper than any app's own
 * data goes.
 */
export async function isWithinApp(
  store: Store,
  subject: string,
  app: string,
  drive?: string,
): Promise<boolean> {
  // Nothing on another server is the app's to write, so none is contacted.
  if ((await otherServersFor(store, drive ?? '', subject)).length) return false;
  const here = readerWithin(store, drive ?? '', () => []);

  if (await canViewAccess(here, subject, { kind: 'app', root: app }, 'write'))
    return true;
  if (drive === undefined) return false;
  const policy = await grantPolicy(store, drive, app);
  if (!policy || !(await canViewAccess(here, subject, policy, 'write')))
    return false;

  // Outside its own subtree an app writes for the person using it, so the
  // person must be allowed to write there too: being able to use the app
  // does not stretch someone's own rights onto a table they can only read.
  const person = store.getAgent()?.subject;
  if (!person) return false;
  const [personMayWrite] = await (
    await store.getResource(subject)
  ).canWrite(person);

  return personMayWrite;
}

/**
 * The policy for writes a person granted the app outside its subtree. A
 * packaged plugin's Installation gets the packaged-view check that
 * `legacyViewAdapter` uses.
 */
async function grantPolicy(
  store: Store,
  drive: string,
  app: string,
): Promise<ViewPolicy | undefined> {
  const agent = await ownAgent(store, drive, app);
  if (!agent) return undefined;
  const { classes } = server;
  const packaged = (await store.getResource(app)).hasClasses(
    classes.installation,
  );

  return { kind: packaged ? 'packaged' : 'app', root: app, agent };
}

/**
 * The agent whose rights are the app's. An Installation names it itself, which
 * an app can't change (`refuseRightsOnDevice`, and the server's rule). Of any
 * other app only who holds its key says it, as it can write its own resource.
 * In an unhosted drive nobody does. There the drive's own list of identities
 * says it (`tableAgentOf`), which no app can write, and the person signs.
 */
async function ownAgent(
  store: Store,
  drive: string,
  app: string,
): Promise<string | undefined> {
  const resource = await store.getResource(app);
  if (resource.hasClasses(server.classes.installation))
    return notThePerson(store, resource.get(server.properties.pluginAgent));

  return notThePerson(
    store,
    isOnDevice(store, drive)
      ? await tableAgentOf(store, { drive, app })
      : await grantedAgent(store, drive, app),
  );
}

/** Naming the person as its agent would hand an app all they may reach. */
function notThePerson(store: Store, agent: unknown): string | undefined {
  const person = store.getAgent()?.subject;

  return typeof agent === 'string' &&
    agent &&
    person &&
    !sameAgentKey(agent, person)
    ? agent
    : undefined;
}

/** What the app may read of this page's store. */
export const appReads = (
  store: Store,
  place: AppPlace,
  consent?: ReadConsent,
): AppReads =>
  new AppReads(
    store,
    place,
    // Nothing after this checks a read, so where a node holds the key, that
    // node says whose rights count, also for an Installation someone made.
    async () =>
      isOnDevice(store, place.drive)
        ? ownAgent(store, place.drive, place.app)
        : notThePerson(
            store,
            await grantedAgent(store, place.drive, place.app),
          ),
    consent,
  );

/**
 * The app's agent, for rights a person granted it outside its subtree.
 * Looked up once per page; a failed lookup counts as no grant and is tried
 * again next time.
 */
const grantedAgents = new Map<string, Promise<string | undefined>>();

function grantedAgent(
  store: Store,
  drive: string,
  app: string,
): Promise<string | undefined> {
  const key = JSON.stringify([store.getServerUrl(), drive, app]);
  let found = grantedAgents.get(key);

  if (!found) {
    found = appAgentOf(store, { drive, app }).catch(() => {
      grantedAgents.delete(key);

      return undefined;
    });
    grantedAgents.set(key, found);
  }

  return found;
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
  /** The saved View of `table` this app is the tab of, if any. */
  view?: string,
  /** The resource this app is the default view of, if any. */
  pageOf?: string,
  /** What the person allows it to read. Without it nobody is asked. */
  consent?: ReadConsent,
  /** Asks the person whether this app may change a table of theirs. */
  questions?: TableQuestions,
): Promise<unknown> {
  await refuseInactive(store, { drive, app });
  const reads = appReads(store, { app, drive, table, pageOf }, consent);
  await reads.reach(idsLookedUp(request));

  switch (request.op) {
    case 'apply': {
      if (!changes) throw new Error('This host cannot apply changes.');
      // The frame sends them, so they can be anything.
      const { intents } = request as unknown as { intents: AppIntent[] };
      if (Array.isArray(intents))
        intents.forEach(intent => refuseNoProperty(intent?.set));

      return await changes
        .apply(intents)
        .catch(e => explainRefusal(store, e, intents));
    }

    case 'undo':
      if (!changes) throw new Error('This host cannot undo changes.');

      return await changes.undo();

    case 'app':
      return app;

    case 'data': {
      // The page of one resource: the app's package is the default view of
      // that resource's class, so the resource is all it is pointed at.
      if (pageOf) return { resource: pageOf };

      // The table it was pointed at, if any, and its own otherwise. So one
      // app can be its own thing on its own page and a view of someone
      // else's rows on a table tab, without knowing which it is.
      const resource = await store.getResource(app);
      const schema = await readSchema(store, drive);
      const value = await schemaValue(store, schema, resource, 'app-data');
      const own = typeof value === 'string' && value ? value : undefined;
      const subject = table ?? own;

      if (!subject) return undefined;

      // The app names its own table itself, so that can be any resource.
      if (!table) await reads.reach([subject]);

      // The row class comes off the table rather than the app: a table already
      // names what its rows are, and duplicating that on the app would be two
      // places to disagree.
      const tableResource = await store.getResource(subject);
      if (!table && !tableResource.error) await reads.require(subject);
      // A table an importer's Set up created together with others (a
      // manifest `destination.tables`): its siblings, by the keys the
      // manifest declared, so a view of transactions can find statements.
      const siblings = await destinationTablesFor(store, drive, subject);
      const rowClass = tableResource.get(core.properties.classtype) as
        | string
        | undefined;
      // One of its own is found by name too, as it will be when the app gets a
      // second one (`addAppTable`).
      const tables =
        siblings ??
        (table
          ? undefined
          : {
              [appTableKey(
                tableResource.get(core.properties.name) as string | undefined,
              )]: { table: subject, rowClass },
            });

      return {
        table: subject,
        rowClass,
        ...(tables ? { tables } : {}),
        // The tab this app is on, so it can tell its tabs apart. Only with a
        // table: a View is always a table's tab, so one without is ignored.
        ...(table && view ? { view } : {}),
      };
    }

    case 'get':
      return readForApp(
        reads,
        required(request.subject, 'subject'),
        !request.unasked,
      );

    case 'readFile': {
      const actor = store.getAgent();
      const serverUrl = store.getServerUrl();

      const current = () => {
        if (store.getAgent() !== actor || store.getServerUrl() !== serverUrl)
          throw new Error('This view session is no longer current');
      };

      return readViewFile(
        store,
        required(request.subject, 'subject'),
        current,
        async subject => {
          await reads.read(subject);
        },
      );
    }

    case 'uploadFile': {
      const file = appUploadFile(request.file);
      if (!store.getAgent()) throw new Error('Sign in before uploading a file');
      await appDelivered(store, { drive, app });
      const [subject] = await store.uploadFiles([file], app);
      if (!subject) throw new Error('The upload did not create a file');

      return subject;
    }

    // The frame has no network, and this page must not fetch a URL a frame
    // names with the person's cookies or from inside their network. So the
    // drive's node downloads it, under its own address rules, into a File
    // where the app may write.
    case 'importFile': {
      const url = importUrl(request.url);
      const parent = request.parent ?? app;
      const file = {
        ...optionalText(request.filename, 'filename'),
        ...optionalText(request.mimeType, 'mimeType'),
      };

      needsNode(store, drive);
      await refuseOutsideApp(store, parent, app, drive);
      const { origin } = new URL(url);
      if (origin !== new URL(store.getServerUrl(drive)).origin)
        await reads.contact(origin);

      const { subject } = await postAppWrite(store, drive, app, {
        op: 'importFile',
        parent,
        url,
        // Where a redirect may go, besides the host of `url`.
        importHosts: consent?.contacts().map(each => new URL(each).host) ?? [],
        ...file,
      });
      await refresh(store, subject);

      return { subject };
    }

    // A document's body as Markdown. The node converts it: the converter
    // that writes a body lives there, and one that reads it back has to
    // agree with it. Bounded like `get`.
    // `readMarkdown` answers the body's version with it, for `ifVersion`.
    case 'getMarkdown':

    case 'readMarkdown': {
      const subject = required(request.subject, 'subject');

      await reads.read(subject);

      const read = await readMarkdown(store, drive, subject);

      return request.op === 'getMarkdown' ? read.markdown : read;
    }

    // Written as the app, like `save`, and on the node: the whole body is
    // replaced, as one edit on the document's existing state, not from a
    // copy here. With `ifVersion` the node refuses (`conflict`) when the
    // body changed since that version was read.
    case 'setMarkdown': {
      const subject = required(request.subject, 'subject');

      if (typeof request.markdown !== 'string')
        throw new Error('markdown is required');

      await refuseOutsideApp(store, subject, app, drive, questions, [
        { op: 'save', subject },
      ]);
      await postAppWrite(store, drive, app, {
        op: 'setMarkdown',
        subject,
        markdown: request.markdown,
        ...optionalText(request.ifVersion, 'ifVersion'),
      });
      await refresh(store, subject);

      return { subject };
    }

    // Many `get`s in one round trip: each subject is read exactly as `get`
    // reads it, so it sees the person's own writes. One that cannot be read is
    // reported in its place rather than failing the rest.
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
              reads,
              subject,
              !request.unasked,
            );

            return { ...rest, props: propVals, loading: false };
          } catch (e) {
            return { subject, error: (e as Error).message };
          }
        }),
      );
    }

    case 'query': {
      // A collection, not `search`. Search drops `filters` whenever it falls
      // back to the local index — property-value constraints need the
      // server's — so an app asking for its own children quietly received the
      // whole drive. Wrong, and a far bigger answer than it asked for.
      const query = parseViewQuery(
        request as unknown as Record<string, unknown>,
      );
      const inside = await isInside(store, reads, query);
      const found = await runViewQuery(
        store,
        query,
        // On a table tab the rows are asked for, and those are in the table's
        // drive, which need not be the app's.
        (table && (await findOwningDrive(store, table))) || drive,
      );

      return inside ? found : await reads.only(found);
    }

    case 'search':
      return await reads.only(
        await runViewSearch(
          store,
          parseViewSearch(request as unknown as Record<string, unknown>),
        ),
      );

    case 'context':
      return {
        subject: table ?? app,
        agent: store.getAgent()?.subject,
      };

    case 'create': {
      // Defaulting the parent to the app is not a convenience: it is the one
      // place a view may always write, so it is the only sensible default.
      const parent = request.parent ?? app;
      const write: NativeAppWrite = {
        op: 'create',
        parent,
        isA: request.isA ?? [],
        propVals: request.propVals ?? {},
      };

      await refuseOutsideApp(store, parent, app, drive, questions, [write]);

      const { subject } = await writeAsApp(store, drive, app, write).catch(e =>
        explainRefusal(store, e, [{ isA: request.isA, set: request.propVals }]),
      );

      if (!store.noServer) await refresh(store, subject, {});

      return { ...answerOf(await store.getResource(subject)), subject };
    }

    case 'save': {
      const subject = required(request.subject, 'subject');
      // `save` on the server only sets, so a property the view removed goes
      // as its own write. Set first: an app that moves a value to another
      // property still has it when the new one is refused. If the removal
      // fails, the view keeps it for the next save.
      const removed = (request.remove ?? []).filter(
        (p): p is string => typeof p === 'string' && p !== '',
      );

      await refuseOutsideApp(store, subject, app, drive, questions, [
        {
          op: 'save',
          subject,
          propVals: request.propVals ?? {},
          properties: removed,
        },
      ]);

      await writeAsApp(store, drive, app, {
        op: 'save',
        subject,
        propVals: request.propVals ?? {},
      }).catch(e =>
        explainRefusal(store, e, [{ subject, set: request.propVals }]),
      );

      if (removed.length) {
        await writeAsApp(store, drive, app, {
          op: 'remove',
          subject,
          properties: removed,
        });
      }

      await refresh(store, subject, {
        ...Object.fromEntries(removed.map(p => [p, undefined])),
        ...request.propVals,
      });

      return { subject };
    }

    case 'destroy': {
      const subject = required(request.subject, 'subject');

      await refuseOutsideApp(store, subject, app, drive, questions, [
        { op: 'destroy', subject },
      ]);
      await destroyAsApp(store, drive, app, subject);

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

      return await proxyFetch(
        proxy.origin,
        request,
        mintedCapabilities.get(mintedKey(store, proxy, app)) ?? [],
      );
    }

    // Another app's export, over the same signed route as MCP uses. It runs
    // with the person's rights and can answer with any data in the drive.
    case 'call':
      return await callExport(
        store,
        reads,
        drive,
        required(request.interface, 'interface'),
        required(request.function, 'function'),
        request.args,
      );

    case 'proxyConnections':
      return proxy
        ? await proxy.connections(required(request.platform, 'platform'))
        : [];

    // The public OpenAPI document the configured proxy serves for a platform,
    // as text. It holds no credential and needs no connection; the frame
    // cannot fetch it itself (`connect-src 'none'`).
    case 'proxyPlatforms': {
      if (!proxy)
        throw new Error('This host cannot reach the integration proxy.');

      return {
        origin: proxy.origin,
        platforms: await proxyPlatforms(proxy.origin),
      };
    }

    case 'proxyDocument': {
      if (!proxy)
        throw new Error('This host cannot reach the integration proxy.');

      return await proxyDocument(
        proxy.origin,
        required(request.platform, 'platform'),
      );
    }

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

/** What {@link explainRefusal} reads of a write. */
interface AppIntent {
  subject?: string;
  isA?: string[];
  set?: Record<string, unknown>;
}

/**
 * Throws `refusal`, or something more useful when a write put a value in a
 * column that does not take it: what to write there instead. Looked into only
 * after a refusal, so a write that is right costs nothing extra.
 */
async function explainRefusal(
  store: Store,
  refusal: unknown,
  writes: AppIntent[],
): Promise<never> {
  // The frame sends them, so they can be anything.
  for (const write of Array.isArray(writes) ? writes : [])
    for (const [property, value] of Object.entries(write?.set ?? {})) {
      const message = await selectColumn(store, property, write)
        .then(
          async column =>
            selectMistake(column, value) ??
            (await valueMistake(store, property, value)),
        )
        .catch(() => undefined);
      if (message) throw new Error(message);
    }

  throw refusal;
}

/** What to write in a column that is not a select, if `value` does not fit. */
async function valueMistake(store: Store, property: string, value: unknown) {
  const { datatype } = await store.getProperty(property);

  try {
    validateDatatype(value as AtomicValue, datatype);
  } catch {
    const name = (await store.getResource(property)).title;

    return datatypeMistake({ name, datatype }, value);
  }
}

async function selectColumn(store: Store, property: string, row: AppIntent) {
  const isA = [
    row.isA ??
      (await store.getResource(row.subject!)).getSubjects(core.properties.isA),
  ].flat();
  const [column] = await Promise.all(
    [property, ...isA].map(subject => store.getResource(subject)),
  );
  // The app names these itself, so a message must not tell what they are.
  const nameOf = (resource: Resource) =>
    isReadableById(resource) ? resource.title : resource.subject;
  const { enum: options = [], maxItems } = getEffectiveConstraint(
    store,
    isA,
    property,
  );

  return {
    name: nameOf(column),
    single: maxItems === 1,
    options: await Promise.all(
      options
        .filter(option => typeof option === 'string')
        .map(async subject => ({
          subject,
          name: nameOf(await store.getResource(subject)),
        })),
    ),
  };
}

/**
 * Whether a query lists the children of something the app may read, so all it
 * finds is the app's to read too. Asks the person about any other parent.
 */
async function isInside(
  store: Store,
  reads: AppReads,
  { property, value, filters }: ViewQuery,
): Promise<boolean> {
  const parent = [{ property, value }, ...filters].find(
    filter => filter.property === core.properties.parent && filter.value,
  )?.value;
  if (!parent) return false;
  await reads.reach([parent]);
  if (await reads.allows(parent)) return true;

  const resource = await store.getResource(parent).catch(() => undefined);
  // Nothing to ask about: unknown here, or schema, of which the app may read
  // each part but not get a list.
  if (!resource || resource.error || isReadableById(resource)) return false;
  await reads.require(parent, parent);

  return true;
}

/** One resource, as this person's store has it. What `get` answers. */
async function readForApp(reads: AppReads, subject: string, mayAsk = true) {
  return answerOf(await reads.read(subject, mayAsk));
}

const answerOf = (resource: Resource) => ({
  subject: resource.subject,
  title: resource.title,
  propVals: withCreatedBy(
    resource,
    Object.fromEntries(storedValues(Object.entries(resource.getPropVals()))),
  ),
});

/**
 * `store.apply` and `store.undo` for one app frame: written as the app, and
 * only where the app may write, like every other write it makes.
 */
export function appChanges(
  store: Store,
  drive: string,
  app: string,
  questions?: TableQuestions,
): ViewChanges {
  return new ViewChanges(store, {
    authorize: (subject, changes) =>
      refuseOutsideApp(
        store,
        subject,
        app,
        drive,
        questions,
        changes?.map(asAppWrite) ?? [{ op: 'save', subject }],
      ),
    writes: {
      create: async ({ parent, isA, propVals }) => {
        const { subject } = await writeAsApp(store, drive, app, {
          op: 'create',
          parent,
          isA,
          propVals,
        });
        // Into this store, so a query right after already lists it.
        await refresh(store, subject, propVals);

        return subject;
      },
      set: async (subject, propVals) => {
        await writeAsApp(store, drive, app, { op: 'save', subject, propVals });
        await refresh(store, subject, propVals);
      },
      remove: async (subject, properties) => {
        await writeAsApp(store, drive, app, {
          op: 'remove',
          subject,
          properties,
        });
        await refresh(
          store,
          subject,
          Object.fromEntries(properties.map(p => [p, undefined])),
        );
      },
      destroy: subject => destroyAsApp(store, drive, app, subject),
    },
  });
}

/** A change of an `apply`, as the write it becomes. */
const asAppWrite = ({
  op,
  subject,
  parent,
  isA,
  properties,
}: PlannedChange): NativeAppWrite => ({
  op: op === 'set' ? 'save' : op,
  ...(op === 'create' ? { parent, isA } : { subject }),
  ...(op === 'remove'
    ? { properties: properties.map(each => each.property) }
    : {
        propVals: Object.fromEntries(
          properties.map(each => [each.property, each.to]),
        ),
      }),
});

/** The store itself keeps a value under any text, also under "undefined". */
function refuseNoProperty(propVals: object = {}): void {
  for (const property of Object.keys(propVals)) {
    const mistake = propertyMistake(property);
    if (mistake) throw new Error(mistake);
  }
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
): Promise<{ subject: string }> {
  refuseNoProperty(request.propVals);
  await refuseAppItself(store, drive, app, request);

  // No server: the device's host holds the app's key and signs the write.
  if (store.noServer) {
    return await noServerHost(store).appWrite(drive, app, request);
  }

  // An unhosted drive has no node to hold the app's key
  // or take its writes. The person's own agent signs them here; the callers
  // above have already confined the write to what the app may write.
  if (store.isUnhostedDrive(drive)) {
    await refuseRightsOnDevice(store, drive, app, request);

    return await writeOnDevice(store, request);
  }

  return await sendAppWrite(store, drive, app, request);
}

/**
 * What only the person changes on the app itself: who may read and write it,
 * where it is, and the catalog entry it came from, which decides what it may
 * ask for (`questionAbout`). The same rule as `refuse_app_itself` in
 * `atomic_lib::app_rights`.
 */
async function refuseAppItself(
  store: Store,
  drive: string,
  app: string,
  { subject, propVals = {}, properties = [] }: NativeAppWrite,
): Promise<void> {
  if (!sameSubject(subject, app)) return;
  const resource = await store.getResource(app);
  // A view that sends the same value back changes nothing.
  const changed = [
    ...properties,
    ...Object.keys(propVals).filter(
      property =>
        JSON.stringify(propVals[property]) !==
        JSON.stringify(resource.get(property)),
    ),
  ];
  if (changed.length === 0) return;
  const right = changed.find(property => RIGHTS.includes(property));
  if (right) throw new Error(ownRightsMistake(right));

  const origin = await catalogProperty(store, drive, app);
  if (origin && changed.includes(origin))
    throw new Error('An app may not change what is installed.');
}

/** From the server's `app_write.rs`, for an app it holds no key for. */
const NO_KEY = 'This app has no key of its own';

/**
 * Every write the drive's node performs as the app goes through here.
 *
 * An app made before a server hosted this drive has no key there. The node
 * refuses before it writes anything, so once the app has a key the same write
 * can go again, still as this person. A new app opens before the node has it;
 * its writes wait until it does.
 */
async function sendAppWrite(
  store: Store,
  drive: string,
  app: string,
  request: { parent?: string; subject?: string },
): Promise<{ subject: string }> {
  const agent = store.getAgent();
  await appDelivered(store, { drive, app }, [request.parent, request.subject]);
  const send = () =>
    postSigned<{ subject: string }>(store, '/app-write', {
      drive,
      app,
      ...request,
    });

  try {
    return await send();
  } catch (e) {
    if (
      e instanceof Error &&
      e.message.includes(NO_KEY) &&
      (await giveMissingAppKey(store, { drive, app }).catch(() => false)) &&
      store.getAgent() === agent
    ) {
      return await send();
    }

    throw e;
  }
}

/** `POST`s JSON to the drive's node, signed by the person (version 2). */
export async function postSigned<T>(
  store: Store,
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const agent = store.getAgent();

  if (!agent) throw new Error('Sign in to use this app');

  const url = `${store.getServerUrl()}${path}`;
  const payload = JSON.stringify(body);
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
    const message = errorMessageFromResponse(
      await response.text(),
      response.status,
    );

    // What an app can act on: read again and retry, or try later.
    if (response.status === 409) throw new HostError('conflict', message);
    if (response.status === 429) throw new HostError('rate-limited', message);

    throw new Error(message);
  }

  return (await response.json()) as T;
}

/**
 * Refuses what only a drive's node can do where there is none: a page with
 * no server, or a drive no server hosts. The Markdown converter and the
 * guarded download both live on the node.
 */
function needsNode(store: Store, drive: string): void {
  if (store.noServer || store.isUnhostedDrive(drive))
    throw new HostError(
      'unsupported',
      'This needs a drive that is hosted on a server',
    );
}

/** A write only the node performs: a body from Markdown, a file from a URL. */
async function postAppWrite(
  store: Store,
  drive: string,
  app: string,
  request: Record<string, unknown>,
): Promise<{ subject: string }> {
  needsNode(store, drive);

  return await sendAppWrite(store, drive, app, request);
}

async function readMarkdown(
  store: Store,
  drive: string,
  subject: string,
): Promise<{ markdown: string; version: string }> {
  needsNode(store, drive);

  const { markdown, version } = await postSigned<{
    markdown?: unknown;
    version?: unknown;
  }>(store, '/app-document-markdown', { subject });

  return {
    markdown: typeof markdown === 'string' ? markdown : '',
    version: typeof version === 'string' ? version : '',
  };
}

/**
 * The URL of an `importFile`, refused here when the node would refuse it
 * anyway, so the app gets its answer without a round trip. The node is the
 * authority: it also checks the addresses the host resolves to.
 */
function importUrl(value: unknown): string {
  const url = typeof value === 'string' ? URL.parse(value) : null;

  if (!url || url.protocol !== 'https:' || url.username || url.password)
    throw new Error('Only a public https URL can be imported');

  if (url.href.length > 4096) throw new Error('That URL is too long');

  return url.href;
}

function optionalText(value: unknown, name: string): Record<string, string> {
  if (value === undefined || value === null) return {};

  if (typeof value !== 'string' || value.length > 255)
    throw new Error(`${name} is a short text`);

  return value === '' ? {} : { [name]: value };
}

/** As the server's `PROTECTED_CLASSES`: changed by people, not by their apps. */
const PROTECTED: string[] = [
  server.classes.installation,
  server.classes.release,
];

const namesProtected = (classes: unknown) =>
  [classes].flat().some(c => typeof c === 'string' && PROTECTED.includes(c));

/**
 * The server's rule for app writes (`atomic_lib::app_rights`), for a drive
 * with no server to apply it: outside its own data an app changes data, never
 * who may reach it or where it lives. The person signs these writes, so
 * nothing after this would refuse one. Here an app may also never change what
 * is installed: the code it runs, its agent, its status, or a Release.
 */
async function refuseRightsOnDevice(
  store: Store,
  drive: string,
  app: string,
  request: NativeAppWrite,
): Promise<void> {
  const place = request.op === 'create' ? request.parent : request.subject;
  if (!place) return;

  const values: Record<string, unknown> = request.propVals ?? {};
  const target =
    request.op === 'create' ? undefined : await store.getResource(place);
  const isA = target?.get(core.properties.isA);
  // A view that sends the same value back changes nothing. For a create, that
  // can only be the parent it is made under.
  const current = (property: string) =>
    target
      ? target.get(property)
      : property === core.properties.parent
        ? place
        : undefined;
  const changed = [
    ...Object.keys(values).filter(
      property =>
        JSON.stringify(values[property]) !== JSON.stringify(current(property)),
    ),
    ...(request.properties ?? []),
  ];

  if (
    changed.some(property => INSTALLED.includes(property)) ||
    namesProtected(request.isA) ||
    (changed.includes(core.properties.isA) &&
      (namesProtected(isA) || namesProtected(values[core.properties.isA]))) ||
    (namesProtected(isA) && request.op === 'destroy') ||
    [isA].flat().includes(server.classes.release)
  ) {
    throw new Error('An app may not change what is installed.');
  }

  await refuseAppClass(store, drive, app, request, changed);

  if (target && (await isGrantedTable(store, target, drive, app)))
    throw new Error(TABLE_ITSELF);

  const rights = changed.filter(property => RIGHTS.includes(property));

  if (rights.length === 0) return;

  const moved = values[core.properties.parent];
  const own =
    (await isWithinApp(store, place, app)) &&
    (typeof moved !== 'string' || (await isWithinApp(store, moved, app)));

  if (!own) {
    throw new Error(`An app may not change ${rights[0]} outside its own data`);
  }
}

/** An app makes another one only in its own data, and stays an app itself. */
async function refuseAppClass(
  store: Store,
  drive: string,
  app: string,
  { op, parent, subject, isA, propVals }: NativeAppWrite,
  changed: string[],
): Promise<void> {
  const { isA: classes } = core.properties;
  if (!isA?.length && !changed.includes(classes)) return;
  const appClass = (await readSchema(store, drive)).classes?.app;
  if (!appClass) return;
  const isApp = [isA, propVals?.[classes]]
    .flat()
    .some(each => sameSubject(each, appClass));
  const place = op === 'create' ? parent : subject;

  if (op !== 'create' && sameSubject(subject, app)) {
    if (!isApp) throw new Error('An app may not change what is installed.');
  } else if (isApp && !(await isWithinApp(store, place!, app)))
    throw new Error('An app may only make another app in its own data');
}

const TABLE_ITSELF =
  'An app may change the rows of this table, not the table itself or its views';

/**
 * Whether `resource` is a table that names the app in its own rights, or a
 * view of one that is not the app's own tab: a person let the app change its
 * rows. The same rule as `refuse_table_itself` in `atomic_lib::app_rights`.
 */
async function isGrantedTable(
  store: Store,
  resource: Resource,
  drive: string,
  app: string,
): Promise<boolean> {
  const { table: tableClass, view } = dataBrowser.classes;
  const parent = resource.get(core.properties.parent);
  const table = resource.hasClasses(tableClass)
    ? resource
    : resource.hasClasses(view) &&
        resource.get(dataBrowser.properties.viewKind) !== app &&
        typeof parent === 'string'
      ? await store.getResource(parent)
      : undefined;
  if (!table?.hasClasses(tableClass)) return false;

  const agent = (await grantPolicy(store, drive, app))?.agent;

  return (
    !!agent &&
    namesAgent(table.get(core.properties.write), agent) &&
    !(await isWithinApp(store, resource.subject, app))
  );
}

/**
 * Refuses values of another type than their property has, all of them before
 * anything is written, as a server does. `Resource.set` checks one at a time,
 * which left the ones before the wrong one behind: a row with only half of it.
 */
async function refuseInvalid(
  store: Store,
  propVals: NativeAppWrite['propVals'] = {},
): Promise<void> {
  for (const [property, value] of Object.entries(propVals)) {
    if (value === undefined) continue;
    // One that cannot be loaded is not checked by `set` either.
    const found = await store.getProperty(property).catch(() => undefined);
    if (!found) continue;

    try {
      validateDatatype(value as AtomicValue, found.datatype);
    } catch (e) {
      throw new Error(
        `Error validating ${found.shortname} with value ${JSON.stringify(value)}: ${(e as Error).message}`,
      );
    }
  }
}

/**
 * Refuses values that a class of the row does not allow, such as an option its
 * column does not have. `save` checks this too, but by then the values are in
 * the store, which keeps them: the row was there after a reload.
 */
async function refuseBreakingClass(
  store: Store,
  { subject, isA, propVals = {} }: NativeAppWrite,
): Promise<void> {
  const row = subject ? await store.getResource(subject) : undefined;

  const get = (property: string): unknown =>
    property in propVals
      ? propVals[property]
      : property === core.properties.isA && isA
        ? isA
        : row?.get(property);
  const classes = [get(core.properties.isA) ?? []].flat() as string[];
  const known = new Map(
    await Promise.all(
      classes.map(
        async each =>
          [each, await store.getResource(each).catch(() => undefined)] as const,
      ),
    ),
  );

  checkResourceConstraints(
    { subject: subject ?? '', getClasses: () => classes, get },
    each => known.get(each) ?? store.resources.get(each),
  );
}

/** `writeAsApp` for an unhosted drive: the store saves it into the device's database. */
async function writeOnDevice(
  store: Store,
  request: NativeAppWrite,
): Promise<{ subject: string }> {
  await refuseInvalid(store, request.propVals);
  if (request.op === 'create' || request.op === 'save')
    await refuseBreakingClass(store, request);

  if (request.op === 'create') {
    const resource = await store.newResource({
      parent: request.parent,
      isA: request.isA,
    });

    try {
      for (const [property, value] of Object.entries(request.propVals ?? {})) {
        await resource.set(property, value as never);
      }

      await resource.save();
    } catch (e) {
      // The app hears that there is no row, so there must be none.
      store.removeResource(resource.subject);
      throw e;
    }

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
): Promise<void> {
  await writeAsApp(store, drive, app, { op: 'destroy', subject });
  store.removeResource(subject);
}

/** How long the socket gets to bring a write the server has just confirmed. */
const PUSH_GRACE = 50;

/**
 * Brings this page's copy of a resource the app just wrote up to date.
 *
 * The write went through `/app-write`, not through this store, so the copy
 * cached here is the one from before it. The next `get` from the view read
 * that stale copy: an app that compares what it imports with what is stored
 * saw its own last write as missing and wrote it again. Best effort: the
 * write already succeeded, so a failed refresh is not the view's error.
 *
 * The socket brings the same write, usually before the server's answer. With
 * `wrote` (the values, `undefined` for a removed one) a copy that has them is
 * left as it is, which saves a round trip per write. Values the server wrote
 * down differently are asked for, as is everything without `wrote`.
 */
async function refresh(
  store: Store,
  subject: string,
  wrote?: Record<string, unknown>,
): Promise<void> {
  // A write on this device went through this store already.
  if (store.isUnhostedSubject(subject)) return;

  if (wrote && (await arrives(store, subject, wrote))) return;

  // Replace rather than merge: a merge keeps properties the write removed.
  // `applyIncoming` still refuses to clobber unsaved local edits.
  await store
    .fetchResourceFromServer?.(subject, { forceOverride: true })
    .catch(() => undefined);
}

/** Whether this page's copy of `subject` has the values of `wrote`, or gets
 *  them within {@link PUSH_GRACE}. */
async function arrives(
  store: Store,
  subject: string,
  wrote: Record<string, unknown>,
): Promise<boolean> {
  const has = () => {
    const copy = store.resources.get(store.normalizeSubject(subject));

    return (
      !!copy &&
      !copy.loading &&
      !copy.error &&
      Object.entries(wrote).every(
        ([property, value]) =>
          JSON.stringify(copy.get(property)) === JSON.stringify(value),
      )
    );
  };

  if (has()) return true;
  if (!store.getSyncStatus().serverConnected) return false;

  return await new Promise(resolve => {
    const done = (found: boolean) => {
      clearTimeout(timer);
      stop();
      resolve(found);
    };

    const timer = setTimeout(() => done(false), PUSH_GRACE);
    const stop = store.on(StoreEvents.ResourceUpdated, () => {
      if (has()) done(true);
    });
  });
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
  drive: string,
  questions?: TableQuestions,
  /** What it does there: rows of a table may be asked for, nothing else. */
  writes: NativeAppWrite[] = [],
): Promise<void> {
  if (await isWithinApp(store, subject, app, drive)) return;

  // Looking what is there would contact that server, and no yes allows it.
  if ((await otherServersFor(store, drive, subject)).length > 0)
    throw new Error(OUTSIDE_APP_MESSAGE);

  if (questions && writes.length > 0) {
    // What no yes can allow is refused before anybody is asked.
    for (const write of writes)
      await refuseRightsOnDevice(store, drive, app, write);

    // The right itself decides, not the answer.
    if (
      (await questions.ask(writes)) &&
      (await isWithinApp(store, subject, app, drive))
    )
      return;
  }

  throw new Error(OUTSIDE_APP_MESSAGE);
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
  reads: AppReads,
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

  await reads.require(drive, drive);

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

/**
 * `GET /catalog/<platform>.yaml` from the proxy at `origin`, and the optional
 * `<platform>.selection.json` next to it. Text only: the frame parses it.
 */
export async function proxyDocument(
  origin: string,
  platform: string,
): Promise<{ text: string; selection?: string }> {
  if (!isPlatformId(platform)) throw new Error('Invalid platform');

  const read = async (file: string) => {
    const response = await fetch(new URL(`/catalog/${file}`, origin).href, {
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(PROXY_TIMEOUT),
    });

    if (response.status === 404) return undefined;

    if (!response.ok)
      throw new Error(
        `The integration catalog answered HTTP ${response.status}`,
      );

    return await limitedText(response);
  };

  const [text, selection] = await Promise.all([
    read(`${platform}.yaml`),
    read(`${platform}.selection.json`),
  ]);

  if (text === undefined)
    throw new Error(`The integration catalog has no platform ${platform}`);

  return { text, ...(selection === undefined ? {} : { selection }) };
}

/** One service the integration proxy offers: public metadata only. */
export interface ProxyPlatform {
  id: string;
  name: string;
  description?: string;
  /** A `data:` SVG or PNG, or an https URL. Only ever for an `<img>`. */
  icon?: string;
}

/**
 * The services the integration proxy offers, from its `/catalog/apps` index
 * (at most 1,000). Entries with an invalid or repeated id are skipped.
 */
export async function proxyPlatforms(origin: string): Promise<ProxyPlatform[]> {
  const response = await fetch(new URL('/catalog/apps', origin).href, {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(PROXY_TIMEOUT),
  });

  if (!response.ok)
    throw new Error(`The integration catalog answered HTTP ${response.status}`);

  const index = JSON.parse(await limitedText(response)) as unknown;
  const platforms =
    index && typeof index === 'object' && !Array.isArray(index)
      ? (index as { platforms?: unknown }).platforms
      : undefined;

  if (!Array.isArray(platforms))
    throw new Error('The integration catalog index has no platforms');

  const text = (value: unknown, max: number) =>
    typeof value === 'string' && value.trim()
      ? value.trim().slice(0, max)
      : undefined;
  const picture = (value: unknown) =>
    typeof value === 'string' &&
    value.length <= 20_000 &&
    /^(https:\/\/|data:image\/(svg\+xml|png)[;,])/i.test(value)
      ? value
      : undefined;
  const found = new Map<string, ProxyPlatform>();

  for (const entry of platforms.slice(0, 1000)) {
    const row = (entry ?? {}) as Record<string, unknown>;
    const { id, name, description } = row;

    if (!isPlatformId(id) || found.has(id)) continue;

    const summary = text(description, 500);
    const icon = picture(row.icon);
    found.set(id, {
      id,
      name: text(name, 200) ?? id,
      ...(summary ? { description: summary } : {}),
      ...(icon ? { icon } : {}),
    });
  }

  return [...found.values()];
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
