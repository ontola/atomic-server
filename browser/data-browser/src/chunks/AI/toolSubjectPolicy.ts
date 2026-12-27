// @wc-ignore-file
import { isOwnServerUrl, type Resource, type Store } from '@tomic/react';

/**
 * Which hosts the assistant's tools may load a resource from.
 *
 * A tool argument is written by the model, so a subject in it can name any
 * host. The tools only resolve identifiers (`did:ad:`, `atomic:`), subjects on
 * the person's own server or on a server one of their drives lives on, and the
 * shared vocabulary on `atomicdata.dev`. Anything else is refused before a
 * request is made.
 */
export interface ToolSubjectPolicy {
  /** The store's own server. */
  serverUrl: string | undefined;
  /** Subjects of the person's drives; the hosts of the HTTP ones are allowed. */
  drives: readonly (string | undefined)[];
}

/** Hosts of the vocabulary every build ships constants for. */
const VOCABULARY_ORIGINS: ReadonlySet<string> = new Set([
  'https://atomicdata.dev',
]);

const originOf = (url: string): string | undefined => {
  try {
    const parsed = new URL(url);

    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.origin
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The foreign origin `subject` would be loaded from, or undefined when it is
 * allowed. A subject without a scheme is resolved the way the store does it,
 * against the own server, so `//host/path` is seen for what it is.
 */
export function refusedToolOrigin(
  subject: string,
  { serverUrl, drives }: ToolSubjectPolicy,
): string | undefined {
  let url: URL;

  try {
    url = new URL(subject, serverUrl);
  } catch {
    // Not a URL at all, even against the server: nothing to fetch elsewhere.
    return undefined;
  }

  // `did:ad:`, `atomic:`, `internal:` and the like are resolved by the own
  // server; only these schemes name a host to contact.
  if (!['http:', 'https:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol)) {
    return undefined;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return url.host;
  }

  if (isOwnServerUrl(url.href, serverUrl)) return undefined;
  if (VOCABULARY_ORIGINS.has(url.origin)) return undefined;

  for (const drive of drives) {
    if (drive && originOf(drive) === url.origin) return undefined;
  }

  return url.origin;
}

/** The error a tool returns for a subject on a host that is not allowed. */
export class ToolHostNotAllowedError extends Error {
  public constructor(subject: string, origin: string) {
    super(
      `The host ${origin} is not allowed, so ${subject} was not requested. Tools only read resources on the user's own server and drives, and the shared vocabulary on atomicdata.dev. Do not retry with this host.`,
    );
    this.name = 'ToolHostNotAllowedError';
  }
}

/** Throws when `subject` is on a host the tools may not contact. */
export function assertToolSubjectAllowed(
  subject: string,
  policy: ToolSubjectPolicy,
): void {
  const origin = refusedToolOrigin(subject, policy);

  if (origin !== undefined) throw new ToolHostNotAllowedError(subject, origin);
}

/** Store methods that load what their first argument names. */
const SYNC_LOADING_METHODS: ReadonlySet<PropertyKey> = new Set([
  'getResourceLoading',
  'getResourceSnapshot',
  'subscribe',
]);

/** The same, for the methods that answer with a promise. */
const ASYNC_LOADING_METHODS: ReadonlySet<PropertyKey> = new Set([
  'getResource',
  'getResources',
  'getProperty',
  'fetchResourceFromServer',
  'reloadResource',
  'preloadResourceTree',
]);

/**
 * `store`, with every load checked against the policy first.
 *
 * The tools hand a store to many helpers that take a subject, a class or a
 * property from the model's arguments. Checking in one place, at the store,
 * covers the ones nobody thought to check by hand. `getPolicy` is read on each
 * call, so a drive opened later counts.
 */
export function guardStoreForTools(
  store: Store,
  getPolicy: () => ToolSubjectPolicy,
  /** Told every resource the tools make. */
  onMade?: (subject: string) => void,
): Store {
  return new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;

      if (typeof value !== 'function') return value;

      const method = value as (...args: unknown[]) => unknown;

      if (key === 'newResource' && onMade)
        return async (...args: unknown[]) => {
          const made = (await method.apply(target, args)) as Resource;
          onMade(made.subject);

          return made;
        };

      const isAsync = ASYNC_LOADING_METHODS.has(key);

      if (!isAsync && !SYNC_LOADING_METHODS.has(key)) {
        return method.bind(target);
      }

      return (...args: unknown[]) => {
        const [first] = args;
        const subjects = Array.isArray(first) ? first : [first];

        try {
          for (const subject of subjects) {
            if (typeof subject === 'string') {
              assertToolSubjectAllowed(subject, getPolicy());
            }
          }
        } catch (error) {
          // A promise-returning method fails the way its callers expect.
          if (isAsync) return Promise.reject(error);

          throw error;
        }

        return method.apply(target, args);
      };
    },
  });
}
