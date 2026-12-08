// @wc-ignore-file
const maxEntries = 64;
const maxKeyLength = 128;
const maxValueLength = 16_384;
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

  function read(): Map<string, string> {
    const saved = storage.getItem(namespace);
    if (!saved) return new Map();
    const entries = Object.entries(JSON.parse(saved));

    return new Map(
      entries.filter(
        (pair): pair is [string, string] => typeof pair[1] === 'string',
      ),
    );
  }

  return {
    all: (): Record<string, string> => Object.fromEntries(read()),
    set(key: unknown, value: unknown): void {
      if (
        typeof key !== 'string' ||
        key.length === 0 ||
        key.length > maxKeyLength
      ) {
        throw new Error('Invalid app preference key');
      }

      if (
        value !== null &&
        (typeof value !== 'string' || value.length > maxValueLength)
      ) {
        throw new Error('Invalid app preference value');
      }

      const entries = read();
      if (value === null) entries.delete(key);
      else entries.set(key, value);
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
