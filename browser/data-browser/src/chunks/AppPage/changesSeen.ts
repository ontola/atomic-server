// @wc-ignore-file
import { canonicalizeScheme } from '@tomic/lib';

const PREFIX = 'atomic.app.changes.';

const keyOf = (app: string) => `${PREFIX}${canonicalizeScheme(app)}`;

/**
 * The tables of the person that an app was seen changing while it was checked
 * on this device. An app reads a table long before it changes it, so this is
 * how the first question can be about both. It gives nothing: it only decides
 * what the question says.
 */
export function changesSeen(app: string): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(keyOf(app)) ?? '[]');

    return Array.isArray(kept)
      ? kept.filter(each => typeof each === 'string')
      : [];
  } catch {
    return [];
  }
}

/** `fresh`: after a check of the whole app, which may have new code. */
export function saveChangesSeen(
  app: string,
  tables: string[],
  { fresh }: { fresh: boolean },
): void {
  const all = new Set([
    ...(fresh ? [] : changesSeen(app)),
    ...tables.map(canonicalizeScheme),
  ]);

  try {
    if (all.size > 0)
      localStorage.setItem(keyOf(app), JSON.stringify([...all]));
    else localStorage.removeItem(keyOf(app));
  } catch {
    // Storage is blocked or full: the person is then asked twice.
  }
}
