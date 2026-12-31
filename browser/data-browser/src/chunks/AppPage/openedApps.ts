// @wc-ignore-file
import { blake3 } from '@noble/hashes/blake3.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { canonicalizeScheme } from '@tomic/lib';
import { StoreEvents, type Store } from '@tomic/react';

/**
 * The code each account last agreed to run, per app: `[app, account, hash]`.
 * Entries of two parts, from before the hash was kept, name no code.
 */
const STORAGE_KEY = 'atomic.openedApps';

/** The same hash as the server's `codeHash`. */
export const hashAppCode = (code: string | Uint8Array): string =>
  bytesToHex(blake3(typeof code === 'string' ? utf8ToBytes(code) : code));

const entryOf = (app: string, account: string, ...hash: string[]) =>
  JSON.stringify([
    canonicalizeScheme(app),
    canonicalizeScheme(account),
    ...hash,
  ]);

/** What every entry with a hash for this app and account starts with. */
const prefixOf = (app: string, account: string) =>
  `${entryOf(app, account).slice(0, -1)},`;

export function readOpenedCode(
  app: string,
  account: string,
): string | undefined {
  const prefix = prefixOf(app, account);
  const entry = readEntries().find(e => e.startsWith(prefix));

  return entry && (JSON.parse(entry) as string[])[2];
}

/** Keeps `hash` as the one code of `app` that `account` agreed to run. */
export function saveOpenedCode(app: string, account: string, hash: string) {
  const old = entryOf(app, account);
  const prefix = prefixOf(app, account);

  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        ...readEntries().filter(e => e !== old && !e.startsWith(prefix)),
        entryOf(app, account, hash),
      ]),
    );
  } catch {
    // Storage is blocked or full: the choice then holds for this view only.
  }
}

/**
 * Code the person saves in this page needs no question when it opens, if they
 * chose all of it or edited code they had agreed to. Handles each save at
 * once, so that several in a row follow each other.
 */
export function rememberSavedAppCode(store: Store): () => void {
  return store.on(StoreEvents.AppCodeSaved, (app, code, previous) => {
    const account = store.getAgent()?.subject;
    if (!account) return;

    if (
      previous === undefined ||
      readOpenedCode(app, account) === hashAppCode(previous)
    )
      saveOpenedCode(app, account, hashAppCode(code));
  });
}

type CheckedListener = (app: string) => void;
const checkedListeners = new Set<CheckedListener>();

/** The assistant changed `app` for the person in this page, and it runs. */
export const announceCheckedApp = (app: string) =>
  checkedListeners.forEach(listener => listener(canonicalizeScheme(app)));

export function onCheckedApp(app: string, callback: () => void): () => void {
  const listener: CheckedListener = checked => {
    if (checked === canonicalizeScheme(app)) callback();
  };

  checkedListeners.add(listener);

  return () => checkedListeners.delete(listener);
}

function readEntries(): string[] {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? '[]',
    );

    return Array.isArray(saved)
      ? saved.filter(entry => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}
