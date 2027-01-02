// @wc-ignore-file
import { Datatype, preferencesSchema, type JSONObject } from '@tomic/lib';
import {
  useResourceSnapshot,
  useStore,
  useValue,
  type Store,
} from '@tomic/react';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { retryDelayMs } from '@helpers/retryBackoff';
import { useLocalStorage } from './useLocalStorage';
import { usePrivateDrive } from './usePrivateDrive';

/** The settings that live on the personal drive, by name. */
export const userSettingProps = {
  onboardingPanelOpen: preferencesSchema.properties.onboardingPanelOpen,
  welcomeDrive: preferencesSchema.properties.welcomeDrive,
  desktopDownloadOpened: preferencesSchema.properties.desktopDownloadOpened,
  sidebarPanels: preferencesSchema.properties.sidebarPanels,
} as const;

type SettingValue = boolean | string | JSONObject | undefined;

/** A change to a setting. Can run more than once, so the result must not
 * depend on how often it is applied. */
type Update = (current: unknown) => unknown;

type Unsaved = {
  updates: Update[];
  /** Writes in flight. */
  writes: number;
  /** The drive got a value from here, so the local one is not moved again. */
  written?: boolean;
  error?: string;
};

/**
 * Per local key, the choices the drive does not have yet. Shared by every hook
 * on that key, so a choice shows in all of them at once and one of them saves it.
 */
const unsavedByKey = new Map<string, Unsaved>();
const listeners = new Set<() => void>();
const nothingUnsaved: Unsaved = { updates: [], writes: 0 };
const readUnsaved = (key: string) => unsavedByKey.get(key) ?? nothingUnsaved;

function patchUnsaved(key: string, change: Partial<Unsaved>) {
  unsavedByKey.set(key, { ...readUnsaved(key), ...change });
  listeners.forEach(listener => listener());
}

function subscribeUnsaved(listener: () => void) {
  listeners.add(listener);

  return () => void listeners.delete(listener);
}

const applyUpdates = (updates: Update[], base: unknown) =>
  updates.reduce((value, update) => update(value), base);

/**
 * Asks the server for the private drive again for as long as its read stays
 * failed. A read that timed out leaves an errored resource in the store's
 * cache, and `getResource` hands that same error back for as long as the tab is
 * open, so only going back to the server can heal it. Returns the function
 * that stops asking.
 */
export function retryDriveRead(store: Store, privateDrive: string): () => void {
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  const schedule = () => {
    failures += 1;
    timer = setTimeout(async () => {
      const drive = await store
        .fetchResourceFromServer(privateDrive)
        .catch(() => undefined);

      if (active && (!drive || drive.error)) schedule();
    }, retryDelayMs(failures));
  };

  schedule();

  return () => {
    active = false;
    clearTimeout(timer);
  };
}

/** How the drive side of a setting is doing. */
export type UserSettingStatus = {
  /** The personal drive is read and the setting shows its value. */
  ready: boolean;
  /** A write to the drive is in flight. */
  saving: boolean;
  /** The drive could not be read, or the last write failed. */
  error?: string;
};

/**
 * A per-user setting stored as a property on the signed-in agent's personal
 * drive, so it follows them to every device. `localKey` must be per agent: it
 * holds the fallback used while the drive is loading, and is kept as a cache of
 * the last value. A local value found while the drive has none is moved onto it
 * once the drive is readable, so existing devices keep their choice.
 *
 * `onSaveError` hears once about each write that failed, except that move:
 * nobody asked for it, and it is tried again at the next start.
 */
export function useUserSetting<T extends SettingValue>(
  prop: string,
  localKey: string,
  fallback: T,
  onSaveError?: (error: unknown) => void,
): [T, (value: T | ((current: T) => T)) => void, UserSettingStatus] {
  const store = useStore();
  const { privateDrive, loading } = usePrivateDrive();
  // The snapshot's scalars, not `drive.isReady()`: the Resource object is
  // stable, so a compiled component would never read its loading change.
  const snapshot = useResourceSnapshot(privateDrive);
  const [remote] = useValue(snapshot.resource, prop);
  const [local, setLocal] = useLocalStorage<T | undefined>(localKey, undefined);
  const ready = !!privateDrive && !loading && snapshot.ready;
  const getUnsaved = () => readUnsaved(localKey);
  const unsaved = useSyncExternalStore(
    subscribeUnsaved,
    getUnsaved,
    getUnsaved,
  );

  // One timed-out read of the drive must not leave it unread until a reload.
  const driveFailed = !!snapshot.error;

  useEffect(() => {
    if (!privateDrive || !driveFailed) return;

    return retryDriveRead(store, privateDrive);
  }, [store, privateDrive, driveFailed]);

  const write = useCallback(async () => {
    patchUnsaved(localKey, {
      writes: readUnsaved(localKey).writes + 1,
      error: undefined,
    });
    const chosen = readUnsaved(localKey).updates.length > 0;

    try {
      const resource = await store.getResource(privateDrive!);
      const { updates } = readUnsaved(localKey);
      const current = resource.get(prop);

      // Nothing left when a write that started earlier took these along.
      if (updates.length || current === undefined) {
        const value = applyUpdates(updates, current ?? local);
        await resource.set(
          prop,
          value as never,
          true,
          // Known, so an object is stored right without its definition.
          typeof value === 'object' ? Datatype.JSON : undefined,
        );
        patchUnsaved(localKey, {
          written: true,
          updates: readUnsaved(localKey).updates.filter(
            update => !updates.includes(update),
          ),
        });
        await resource.save();
      }
    } catch (error) {
      // The choice stays applied here; only saving failed.
      patchUnsaved(localKey, { error: String(error) });
      if (chosen) onSaveError?.(error);
    } finally {
      patchUnsaved(localKey, { writes: readUnsaved(localKey).writes - 1 });
    }
  }, [store, privateDrive, prop, localKey, local, onSaveError]);

  useEffect(() => {
    // Read now: another hook on this key may have started a moment ago.
    const { updates, writes, written, error } = readUnsaved(localKey);
    if (!ready || writes || error) return;

    const toMove = !written && remote === undefined && local !== undefined;

    if (updates.length || toMove) {
      void write();
    } else if (
      remote !== undefined &&
      JSON.stringify(remote) !== JSON.stringify(local)
    ) {
      // Shown from the first render at the next start.
      setLocal(remote as T);
    }
  }, [ready, remote, local, localKey, unsaved, write, setLocal]);

  const set = useCallback(
    (next: T | ((current: T) => T)) => {
      const update = (current: unknown) =>
        typeof next === 'function' ? next((current ?? fallback) as T) : next;

      setLocal(current => update(current));

      // Signed out there is nothing to save to.
      if (!privateDrive && !loading) return;

      patchUnsaved(localKey, {
        updates: [...readUnsaved(localKey).updates, update],
      });

      // Not readable yet: the effect above writes it once it is.
      if (ready) void write();
    },
    [setLocal, write, ready, privateDrive, loading, localKey, fallback],
  );

  const value = useMemo(
    () => applyUpdates(unsaved.updates, remote ?? local ?? fallback) as T,
    [unsaved.updates, remote, local, fallback],
  );

  return [
    value,
    set,
    {
      ready,
      saving: unsaved.writes > 0,
      error:
        unsaved.error ?? (snapshot.error ? String(snapshot.error) : undefined),
    },
  ];
}
