// @wc-ignore-file
import type { JSONValue } from '@tomic/react';
import { preferenceMistake } from '@chunks/AppPage/checkAnswers.js';

const maxEntries = 64;
const maxKeyLength = 128;
const maxSerializedLength = 65_536;

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Preferences are browser-local and isolated by current account and installed app. */
export function appPreferences(
  storage: PreferenceStorage,
  app: string,
  account: string,
) {
  const namespace =
    'atomic:view-preferences:v1:' + JSON.stringify([account, app]);

  function read(): Map<string, JSONValue> {
    const saved = storage.getItem(namespace);

    return new Map(saved ? Object.entries(JSON.parse(saved)) : []);
  }

  return {
    all: (): Record<string, JSONValue> => Object.fromEntries(read()),
    set(key: unknown, value: unknown): void {
      if (
        typeof key !== 'string' ||
        key.length === 0 ||
        key.length > maxKeyLength
      ) {
        throw new Error('Invalid app preference key');
      }

      const mistake = preferenceMistake(value);
      if (mistake) throw new Error(mistake);

      const entries = read();
      if (value === null) entries.delete(key);
      else entries.set(key, value as JSONValue);
      const serialized = JSON.stringify(Object.fromEntries(entries));

      if (
        entries.size > maxEntries ||
        serialized.length > maxSerializedLength
      ) {
        throw new Error('App preferences exceed their storage allowance');
      }

      if (entries.size === 0) storage.removeItem(namespace);
      else storage.setItem(namespace, serialized);
    },
  };
}
