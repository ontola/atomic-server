// @wc-ignore-file
import {
  collections,
  core,
  dataBrowser,
  Datatype,
  forms,
  getKnownClassDefBySubject,
  getKnownNameBySubject,
  localFileBytes,
  server,
  urls,
  type Store,
} from '@tomic/react';
import { isEmbeddedVocabulary } from '@tomic/lib';
import { INSTALLED } from '@helpers/extensions/installed';
import { RIGHTS } from '@helpers/extensions/viewPolicy';
import { atomicArgu } from '@tomic/resource-ui/ontologies/atomic-argu';
import type { HostRequest } from './hostStore';

/** What a store needs to say which server it would ask. */
type ServerStore = Pick<
  Store,
  'getServerUrl' | 'getLocalResource' | 'getResource' | 'getClientDb'
>;

/** A URL anywhere in a value of a query string. */
const URLS = /https?:\/\/[^\s"'<>\\\]},]+/gi;

/**
 * The servers that reading `subject` contacts, as origins, other than those the
 * person uses already. Also in the Flutter app, where the host contacts it for
 * the page. One on this device needs none. An `atomic:` or `did:ad:`
 * id never does either: the person's own server or devices have it or not, and
 * a `?drive=` in it only says which drive it is in.
 */
export async function otherServersFor(
  store: ServerStore,
  drive: string,
  subject: string,
  /** Other origins that need no question. */
  more: string[] = [],
): Promise<string[]> {
  // As `Store.normalizeSubject` does, so `//host/x` is another server too.
  const url = URL.parse(subject) ?? URL.parse(subject, store.getServerUrl());
  if (!url || !isHttp(url)) return [];

  const own = [...ownOrigins(store, drive), ...more];
  // An endpoint of the person's own server can look up an id it is given.
  const asked = own.includes(url.origin)
    ? [...url.searchParams.values()].flatMap(urlsIn)
    : [url.href];
  const origins = await Promise.all(
    asked.map(async each => {
      const { origin } = new URL(each);
      const known =
        own.includes(origin) ||
        isShippedSchema(each) ||
        (await isOnDevice(store, each));

      return known ? [] : [origin];
    }),
  );

  return [...new Set(origins.flat())];
}

/**
 * As `otherServersFor`, for a picture or file that the page itself loads from
 * `address`. The browser asks for that one whatever this device knows about the
 * id. Only the bytes of an uploaded file, its `blob` or `chunks`, are read from
 * here instead. The server of this page needs no question either.
 */
export async function otherServersToLoad(
  store: ServerStore,
  drive: string,
  address: string,
  blob?: unknown,
  chunks?: unknown,
): Promise<string[]> {
  // Relative to this page, as the browser does.
  const url = URL.parse(address, document.baseURI);
  if (!url || !isHttp(url)) return [];
  const page = window.location.origin;
  if ([...ownOrigins(store, drive), page].includes(url.origin))
    return otherServersFor(store, drive, url.href, [page]);

  return (await hasBytes(store, blob, chunks)) ? [] : [url.origin];
}

/** `store.getResource`, for what no other server than `allowed` is needed for. */
export function readerWithin(
  store: ServerStore,
  drive: string,
  allowed: () => string[],
): Pick<Store, 'getResource'> {
  return {
    getResource: async (subject: string) => {
      const others = await otherServersFor(store, drive, subject);
      const refused = others.find(origin => !allowed().includes(origin));
      if (refused) throw new Error(`Not allowed to contact ${refused}`);

      return store.getResource(subject);
    },
  } as Pick<Store, 'getResource'>;
}

/**
 * The ids in a frame's request that this page or the drive's server looks up.
 * Not what `AppReads` is given to read: it asks for that itself. Nor where a
 * write goes: another server is never the app's to write (`isWithinApp`).
 * Of the values it has the class and parent, what a collection lists, and the
 * pictures the page loads wherever it shows the row. `addressesSaved` has the
 * addresses it loads there. For the rest see `valuesSaved`: the datatype says
 * what the page does with them.
 */
export function idsLookedUp(request: HostRequest): string[] {
  const args = request as unknown as Record<string, unknown>;

  return textsIn([
    OPENS_SUBJECT.has(request.op) ? args.subject : undefined,
    args.class,
    args.parents,
    args.property,
    args.sortBy,
    listOf(args.filters).map(filter => filter?.property),
    schemaIds(args),
    // Planned before it is checked where they may write.
    listOf(args.intents).map(intent => [
      intent?.subject,
      intent?.parent,
      schemaIds(intent),
    ]),
  ]);
}

/** Host UI about any resource the app names. */
const OPENS_SUBJECT = new Set([
  'openResource',
  'resourceMenu',
  'share',
  'execution',
]);

function schemaIds(write: Record<string, unknown> | undefined): unknown[] {
  return [
    write?.isA,
    valuesIn(write).map(values => [
      Object.keys(values),
      values[core.properties.isA],
      values[core.properties.parent],
      // The class whose members a collection lists.
      values[collections.properties.value],
      PICTURES.map(property => values[property]),
    ]),
  ];
}

/**
 * The addresses a frame's request saves that the page itself loads wherever it
 * shows the resource, whatever this device has: for `otherServersToLoad`.
 */
export function addressesSaved(request: HostRequest): string[] {
  const args = request as unknown as Record<string, unknown>;

  return textsIn(
    [args, ...listOf(args.intents)]
      .flatMap(valuesIn)
      .map(values => ADDRESSES.map(property => values[property])),
  );
}

/** Each property that a frame's request saves, with all text in its value. */
export function valuesSaved(request: HostRequest): [string, string[]][] {
  const args = request as unknown as Record<string, unknown>;

  return [args, ...listOf(args.intents)]
    .flatMap(valuesIn)
    .flatMap(Object.entries)
    .map(([property, value]) => [property, textsWithin(value)]);
}

/** Also from a list as JSON, which a server takes too, or a boxed text. */
function textsWithin(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(textsWithin);
  if (value instanceof String) return [value.valueOf()];
  if (typeof value === 'object' && value !== null)
    return Object.entries(value).flatMap(textsWithin);
  if (typeof value !== 'string') return [];

  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === 'object') return [value, ...textsWithin(parsed)];
  } catch {
    // Not JSON.
  }

  return [value];
}

/** The File that is a picture of a resource: loaded without a click. */
const PICTURES = [
  dataBrowser.properties.icon,
  dataBrowser.properties.image,
  dataBrowser.properties.coverImage,
  atomicArgu.properties.coverImage,
  forms.properties.coverImage,
];

const ADDRESSES = [
  server.properties.downloadUrl,
  dataBrowser.properties.imageUrl,
];

/** Both, as an intent is made from its `set` whatever else it holds. */
const valuesIn = (write: Record<string, unknown> | undefined) =>
  [write?.propVals, write?.set].filter(
    (values): values is Record<string, unknown> =>
      typeof values === 'object' && values !== null,
  );

const ownOrigins = (store: ServerStore, drive: string) =>
  [store.getServerUrl(), store.getServerUrl(drive), drive].map(
    each => URL.parse(each)?.origin,
  );

const listOf = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value : [];

const textsIn = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap(textsIn)
    : typeof value === 'string' || value instanceof String
      ? [value.valueOf()]
      : [];

const isHttp = (url: URL) =>
  url.protocol === 'https:' || url.protocol === 'http:';

/**
 * Terms of the ontologies in this build, of rights and of what is installed, and
 * the datatypes and formats of a column. There is a fixed number of them, so
 * asking for one says nothing about the person. Any other id could.
 */
const isShippedSchema = (subject: string) =>
  isEmbeddedVocabulary(subject) ||
  SHIPPED.includes(subject) ||
  getKnownNameBySubject(subject) !== undefined ||
  getKnownClassDefBySubject(subject) !== undefined;

const SHIPPED: string[] = [
  ...RIGHTS,
  ...INSTALLED,
  ...Object.values(Datatype),
  urls.instances.publicAgent,
  ...Object.values(urls.instances.numberFormats),
  ...Object.values(urls.instances.dateFormats),
];

async function isOnDevice(store: ServerStore, subject: string) {
  try {
    await store.getLocalResource(subject);

    return true;
  } catch {
    return false;
  }
}

async function hasBytes(store: ServerStore, blob: unknown, chunks: unknown) {
  try {
    return !!(await localFileBytes(store.getClientDb(), blob, chunks));
  } catch {
    return false;
  }
}

function urlsIn(value: string): string[] {
  let text = value;

  try {
    // JSON can spell a URL with escapes.
    text = JSON.stringify(JSON.parse(value));
  } catch {
    // Not JSON.
  }

  return (text.match(URLS) ?? []).filter(each => URL.canParse(each));
}
