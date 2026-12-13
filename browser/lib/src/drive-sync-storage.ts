import type { StoreSyncStatus } from './store.js';

type Receipt = NonNullable<StoreSyncStatus['lastDriveSync']>;

/** A historical receipt can label a drive after restart. It says nothing
 * about the current index, connection, or pending edits. */
export function readDriveSync(
  key: string | undefined,
  drive: string,
): Receipt | undefined {
  if (!key) return;

  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const { timestamp, count } = JSON.parse(raw);
    if (
      Number.isSafeInteger(timestamp) &&
      timestamp > 0 &&
      timestamp <= 8.64e15 &&
      Number.isSafeInteger(count) &&
      count >= 0
    )
      return { drive, timestamp, count };
  } catch {
    // Storage can be blocked or the saved value malformed.
  }
}

export function writeDriveSync(
  key: string | undefined,
  { timestamp, count }: Receipt,
): void {
  if (!key) return;

  try {
    localStorage.setItem(key, JSON.stringify({ timestamp, count }));
  } catch {
    // A full or disabled store must not turn a successful sync into a failure.
  }
}
