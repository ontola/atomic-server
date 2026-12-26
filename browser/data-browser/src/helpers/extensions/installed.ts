// @wc-ignore-file
import { canonicalizeScheme } from '@tomic/lib';
import { core, server, type Resource, type Store } from '@tomic/react';
import installed from './installed.json';
import { canViewAccess, RIGHTS } from './viewPolicy';

/**
 * What an app may do is changed only by a person. The same rule as
 * `refuse_installed` in `atomic_lib::app_rights`, whose test compares its lists
 * with `installed.json`. Here it covers the writes a person's own agent signs
 * for an app, on a drive no server hosts.
 */

/** What a person approved when they installed an app. */
export const INSTALLED: string[] = installed.properties;

export const INSTALLED_MESSAGE = 'An app may not change what is installed.';

const CLASSES: string[] = [
  server.classes.installation,
  server.classes.release,
  server.classes.plugin,
];

/** Whether these classes (an `isA` value) make something an installed one. */
export const namesInstalled = (classes: unknown): boolean =>
  [classes].flat().some(c => typeof c === 'string' && CLASSES.includes(c));

/** One spelling: older identifiers have another scheme, JSON may be text. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);

  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, each]) => [key, plain(each)]),
    );
  if (typeof value !== 'string') return value;

  if (/^[[{]/.test(value)) {
    try {
      return plain(JSON.parse(value));
    } catch {
      return value;
    }
  }

  return canonicalizeScheme(value);
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(plain(a)) === JSON.stringify(plain(b));

/** The properties a write changes: not a value that is sent back as it was. A
 *  removal always counts, as this page may not have the latest value yet. */
export function changedProperties(
  current: (property: string) => unknown,
  set: Record<string, unknown> = {},
  remove: string[] = [],
): string[] {
  return [
    ...Object.keys(set).filter(
      property => !same(set[property], current(property)),
    ),
    ...remove,
  ];
}

/**
 * The values of a write by an app, without those only a person decides about
 * and that it sends back as they were: writing one again could undo what the
 * person changes on another device.
 */
export function valuesToWrite<T>(
  current: (property: string) => unknown,
  set: Record<string, T> = {},
): [string, T][] {
  const decided = [...RIGHTS, ...INSTALLED, core.properties.isA];

  return Object.entries(set).filter(
    ([property, value]) =>
      !decided.includes(property) || !same(value, current(property)),
  );
}

const VOCABULARY = 'https://atomicdata.dev/';

/**
 * Whether one of `changed` binds an app to what it was installed from. One
 * that cannot be looked up now does when the app has it (`current`), as
 * installing may have put it there. One the app adds is a setting of its own.
 */
export async function changesOrigin(
  store: Pick<Store, 'getResource'>,
  changed: string[],
  current: (property: string) => unknown,
): Promise<boolean> {
  const origins = await Promise.all(
    changed.map(async property => {
      const term = await store.getResource(property).catch(() => undefined);
      if (!term || term.error || term.loading)
        return (
          current(property) !== undefined && !property.startsWith(VOCABULARY)
        );

      return installed.originShortnames.includes(
        String(term.get(core.properties.shortname)),
      );
    }),
  );

  return origins.includes(true);
}

/**
 * Whether `app` is `subject` or below it: deleting or moving one does so to
 * the other. What cannot be read is above anything this page could change.
 */
export function holdsApp(
  store: Pick<Store, 'getResource'>,
  subject: string,
  app: string,
): Promise<boolean> {
  const policy = { kind: 'packaged', root: subject } as const;

  return canViewAccess(store, app, policy, 'write').catch(() => false);
}

/** Whether `resource` is an Installation, or something it consists of. */
export const isInstalled = (resource: Pick<Resource, 'get'>): boolean =>
  namesInstalled(resource.get(core.properties.isA));
