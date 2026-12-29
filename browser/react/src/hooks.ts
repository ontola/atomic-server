import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useContext,
  createContext,
  useSyncExternalStore,
} from 'react';
import {
  Property,
  Store,
  Resource,
  Datatype,
  datatypeFromUrl,
  truncateUrl,
  JSONValue,
  valToBoolean,
  valToNumber,
  valToArray,
  valToString,
  FetchOpts,
  unknownSubject,
  JSONArray,
  OptionalClass,
  type Core,
  type ResourceSnapshot,
  ResourceEvents,
  StoreEvents,
  canonicalizeScheme,
  LoroLoader,
  core,
  server,
  asError,
  APPEND_RIGHT,
  instances,
  sameAgent,
} from '@tomic/lib';
import type { LoroDoc } from 'loro-crdt';
import { useCurrentAgent } from './useCurrentAgent.js';

export type UseResourceOptions = FetchOpts;

/** Stable live handle for mutation and property hooks. For render-time
 * readiness/error checks use `useResourceSnapshot`'s captured scalar fields.
 */
export function useResource<C extends OptionalClass = never>(
  subject: string = unknownSubject,
  opts: UseResourceOptions = {},
): Resource<C> {
  return useResourceSnapshot<C>(subject, opts).resource;
}

/** Immutable status changes identity on store notifications. The contained
 * Resource stays stable; read properties with useString/useArray/etc.
 */
export function useResourceSnapshot<C extends OptionalClass = never>(
  subject: string = unknownSubject,
  opts: UseResourceOptions = {},
): ResourceSnapshot<C> {
  const store = useStore();
  const memoizedOpts = useMemoizedOpts(opts);

  const subscribe = useCallback(
    (cb: () => void) => store.subscribe(subject, () => cb()),
    [store, subject],
  );
  const getSnapshot = useCallback(
    () => store.getResourceSnapshot(subject, memoizedOpts),
    [store, subject, memoizedOpts],
  );

  return useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot,
  ) as ResourceSnapshot<C>;
}

const stableEmptyArray: string[] = [];

/**
 * Converts an array of Atomic URL strings to an array of Resources.
 * Preserves the previous result when the requested subjects are unchanged.
 */
export function useResources(
  subjects: string[] | undefined = stableEmptyArray,
  opts: FetchOpts = {},
): Map<string, Resource> {
  const store = useStore();
  const memoizedOpts = useMemoizedOpts(opts);

  // Keep the requested spellings and order. The Store intentionally shares
  // a snapshot for did:ad:x and atomic:x, but callers look up their own key.
  const [previous, setPrevious] = useState(subjects);
  const same =
    previous === subjects ||
    (previous.length === subjects.length &&
      previous.every((subject, index) => subject === subjects[index]));
  if (!same) setPrevious(subjects);
  const keys = same ? previous : subjects;
  const reader = useMemo(
    () => resourceListReader(store, keys, memoizedOpts),
    [store, keys, memoizedOpts],
  );

  return useSyncExternalStore(reader.subscribe, reader.read, reader.read);
}

function resourceListReader(store: Store, subjects: string[], opts: FetchOpts) {
  const keys = new Set(subjects);
  const snapshots = new Map<string, ResourceSnapshot>();
  let current = new Map<string, Resource>();
  const dirty = new Set(keys);

  function read() {
    let next: Map<string, Resource> | undefined;

    for (const key of dirty) {
      const snapshot = store.getResourceSnapshot(key, opts);
      if (snapshot === snapshots.get(key)) continue;
      snapshots.set(key, snapshot);
      next ??= new Map(current);
      next.set(key, snapshot.resource);
    }

    dirty.clear();
    if (next) current = next;

    return current;
  }

  function subscribe(notify: () => void) {
    let disposed = false;
    let scheduled = false;
    const unsubs = Array.from(keys, key =>
      store.subscribe(key, () => {
        dirty.add(key);
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (!disposed) notify();
        });
      }),
    );

    // Cover a change between rendering and installing the subscriptions.
    // useSyncExternalStore reads once more after subscribe returns.
    for (const key of keys) dirty.add(key);

    return () => {
      disposed = true;
      unsubs.forEach(off => off());
    };
  }

  return { subscribe, read };
}

/**
 * Hook for using a Property. Will return `undefined` if the Property is not yet
 * loaded, and add Error strings to shortname and description if something goes wrong.
 *
 * Intentionally NOT `useMemo`'d: the underlying `Resource` mutates in
 * place when its fetch completes (loading → false, propvals populate),
 * which `useSyncExternalStore` reflects via a new snapshot tuple — but
 * the Resource *reference* stays the same across renders. A `useMemo`
 * keyed on `[resource, subject]` would therefore freeze on the initial
 * `loading` state and never reflect the populated shortname/datatype,
 * so any form rendered with `<ResourceField property=...>` would show
 * the "loading" label forever. Recomputing the small property object
 * each render is cheap; downstream `useMemo`s on individual fields
 * (`label`, `datatype`) stay valid because those fields are primitives.
 */
export function useProperty(subject: string): Property {
  const resource = useResource<Core.Property>(subject);

  if (resource.loading) {
    return {
      subject,
      datatype: Datatype.UNKNOWN,
      shortname: 'loading',
      description: `Loading property ${subject}`,
      loading: true,
    };
  }

  if (resource.error) {
    return {
      subject,
      datatype: Datatype.UNKNOWN,
      shortname: 'error',
      description: 'Error getting Property. ' + resource.error.message,
      error: resource.error,
    };
  }

  return {
    subject,
    datatype: datatypeFromUrl(resource.props.datatype),
    shortname: resource.props.shortname,
    description: resource.props.description,
    classType: resource.props.classtype,
    isDynamic: !!resource.props.isDynamic,
    allowsOnly: resource.props.allowsOnly,
  };
}

export type SetValue<T extends JSONValue = JSONValue> = (
  val: T | undefined,
) => Promise<void>;

/** Extra options for useValue hooks, mostly related to commits and validation */
type useValueOptions = {
  /**
   * Sends a Commit to the server when the value is changed. Disabled by
   * default. If this is false, you will need to manually call Resource.save()
   * to save changes
   */
  commit?: boolean;
  /**
   * Performs datatype validation. Enabled by default, but this could cause some
   * slowdown when the first validation is done as the Property needs to be
   * present in the store, and might have to be fetched
   */
  validate?: boolean;
  /** Amount of milliseconds to wait (debounce) before applying Commit. Defaults to 100. */
  commitDebounce?: number;
  /**
   * A callback function that will be called when the validation fails. For
   * example, pass a `setError` function. If you want to remove the Error, return `undefined`.
   */
  handleValidationError?: (e: Error | undefined) => unknown;
};

/**
 * Similar to React's `useState` hook. Returns a Value and a Setter as an array
 * of two items. Value will be `undefined` if the Resource isn't loaded yet. The
 * generated Setter function can be called to set the value. Be sure to look at
 * the various options for useValueOptions (debounce, commits, error handling).
 *
 * ```typescript
 * // Simple usage:
 * const resource = useResource('https://atomicdata.dev/classes/Agent');
 * const [shortname, setShortname] = useValue(
 *   resource,
 *   'https://atomicdata.dev/properties/shortname',
 * );
 * ```
 *
 * ```typescript
 * // With options:
 * const resource = useResource('https://atomicdata.dev/classes/Agent');
 * const [error, setError] = useState(null);
 * const [shortname, setShortname] = useValue(
 *   resource,
 *   'https://atomicdata.dev/properties/shortname',
 *   {
 *     commit: true,
 *     validate: true,
 *     commitDebounce: 500,
 *     handleValidationError: setError,
 *   },
 * );
 * ```
 */
export function useValue(
  resource: Resource,
  propertyURL: string,
  opts: useValueOptions = {},
): [JSONValue | undefined, SetValue] {
  const [val, set] = useValueWithSave(resource, propertyURL, opts);

  return [val, set];
}

/**
 * `useValue` plus the debounced `saveResource` its setter schedules with, so
 * sibling hooks (`useArray`'s `push`) write through the same scheduler and
 * error path instead of calling `resource.save()` themselves.
 */
function useValueWithSave(
  resource: Resource,
  propertyURL: string,
  opts: useValueOptions = {},
): [JSONValue | undefined, SetValue, () => void] {
  const {
    commit = false,
    validate = true,
    commitDebounce = 100,
    handleValidationError,
  } = opts;

  const store = useStore();

  // Subscribe to per-property `LocalChange` (from `set()`) AND
  // store-level notify (from remote WS UPDATEs that don't fire
  // LocalChange). Either signal re-runs `resource.get(propertyURL)`.
  const stable = resource.stable;
  const subject = resource.subject;
  const subscribe = useCallback(
    (cb: () => void) => {
      const u1 = store.subscribe(subject, () => cb());
      const u2 = stable.on(ResourceEvents.LocalChange, p => {
        if (p === '' || p === propertyURL) cb();
      });

      return () => {
        u1();
        u2();
      };
    },
    [store, subject, stable, propertyURL],
  );
  const getSnapshot = () => resource.get(propertyURL);
  const val = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const scheduler = useMemo(
    () => store.createSaveScheduler(stable),
    [store, stable],
  );
  useEffect(
    () => () => {
      void scheduler.flush();
    },
    [scheduler],
  );
  const saveResource = useCallback(() => {
    if (commit) scheduler.schedule(commitDebounce);
  }, [scheduler, commitDebounce, commit]);

  /**
   * Validates the value. If it fails, it calls the function in the second
   * Argument. Pass `undefined` to remove existing value.
   */
  const validateAndSet = useCallback(
    async (newVal: JSONValue): Promise<void> => {
      try {
        if (newVal === undefined) {
          resource.__internalObject.remove(propertyURL);
        } else {
          await resource.__internalObject.set(propertyURL, newVal, validate);
        }

        saveResource();
        handleValidationError?.(undefined);
      } catch (e) {
        if (handleValidationError) handleValidationError(asError(e));
        else store.notifyError(e);
      }
    },

    [
      // Optimization: We don't need to track the whole resource here since the underlying reference is stable.
      resource.__internalObject,
      handleValidationError,
      store,
      validate,
      saveResource,
      propertyURL,
    ],
  );

  // `resource.get(prop)` is typed AtomicValue (JSONValue | Uint8Array).
  // useValue's contract is JSONValue-only (binary props live in auxValues
  // and are not surfaced through this hook), so narrow at the boundary.
  return [val as JSONValue | undefined, validateAndSet, saveResource];
}

/**
 * Hook for getting and setting a stringified representation of an Atom in a
 * React component. See {@link useValue}
 */
export function useString(
  resource: Resource,
  propertyURL: string,
  opts?: useValueOptions,
): [string | undefined, SetValue<string>] {
  const [val, setVal] = useValue(resource, propertyURL, opts);

  if (typeof val === 'string') {
    return [val, setVal];
  }

  if (val === undefined) {
    return [undefined, setVal];
  }

  return [valToString(val), setVal];
}

export const noNestedSupport =
  'error:no_support_for_editing_nested_resources_yet';

/**
 * Hook for getting and setting a Subject. Converts Nested resources into paths.
 * See {@link useValue} for more info on using the `set` functionality.
 */
export function useSubject(
  resource: Resource,
  propertyURL: string,
  opts?: useValueOptions,
): [string | undefined, SetValue<string>] {
  const [val, setVal] = useValue(resource, propertyURL, opts);

  if (!val) {
    return [undefined, setVal];
  }

  if (typeof val === 'string') {
    return [val, setVal];
  } else {
    // It's a nested resource
    // TODO: Implement support for this. Get the subject from the Resource, or construct te Path.
    return [noNestedSupport, setVal];
  }
}

const titleHookOpts: useValueOptions = {
  commit: true,
};

const setTitleError = () => {
  throw new Error('Cannot set title of resource with error');
};

/**
 * Returns the most fitting title / name for a Resource. This is either the
 * Name, Shortname, Filename or truncated Subject URL of that resource.
 */
export function useTitle(
  resource: Resource,
  truncateLength = 40,
  opts: useValueOptions = titleHookOpts,
): [string, SetValue<string>] {
  const [name, setName] = useString(resource, core.properties.name, opts);
  const [shortname, setShortname] = useString(
    resource,
    core.properties.shortname,
    opts,
  );
  const [filename, setFileName] = useString(
    resource,
    server.properties.filename,
    opts,
  );

  if (resource.error) {
    return [truncateUrl(resource.subject, truncateLength), setTitleError];
  }

  if (resource.loading) {
    return ['...', setName];
  }

  if (name !== undefined) {
    return [name, setName];
  }

  if (shortname !== undefined) {
    return [shortname, setShortname];
  }

  if (filename !== undefined) {
    return [filename, setFileName];
  }

  const subject = resource?.subject;

  if (typeof subject === 'string' && subject.length > 0) {
    return [truncateUrl(subject, truncateLength), setName];
  }

  return [subject, setName];
}

/**
 * Hook for getting all URLs for some array. Returns the current Array (defaults
 * to empty array) and a callback for validation errors. See {@link useValue}
 */
export function useArray(
  resource: Resource,
  propertyURL: string,
  opts?: useValueOptions,
): [string[], SetValue<JSONArray>, (vals: string[]) => void] {
  const [value, set, saveResource] = useValueWithSave(
    resource,
    propertyURL,
    opts,
  );
  const store = useStore();
  const handleValidationError = opts?.handleValidationError;
  const [stableEmptyResourceArray] = useState<JSONArray>([]);

  const values = useMemo(() => {
    if (value === undefined) {
      return stableEmptyResourceArray;
    }

    try {
      // This cast isn't entirely correct - we should add a `useSubjects` hook.
      // https://github.com/atomicdata-dev/atomic-data-browser/issues/219
      return valToArray(value);
    } catch (e) {
      console.error(e, value, propertyURL, resource.subject);

      // If .toArray() errors, return an empty array. Useful in forms when datatypes haves changed!
      // https://github.com/atomicdata-dev/atomic-data-browser/issues/85
      return stableEmptyResourceArray;
    }
  }, [value, resource, propertyURL, stableEmptyResourceArray]);

  const push = useCallback(
    (val: string[]) => {
      try {
        resource.push(propertyURL, val);
        // Same debounced scheduler as `set`; honours `commit` and
        // `commitDebounce`, and save failures reach `store.notifyError`.
        saveResource();
        handleValidationError?.(undefined);
      } catch (e) {
        if (handleValidationError) handleValidationError(asError(e));
        else store.notifyError(e);
      }
    },

    [resource, propertyURL, saveResource, handleValidationError, store],
  );

  return [values as string[], set, push];
}

/** See {@link useValue} */
export function useNumber(
  resource: Resource,
  propertyURL: string,
  opts?: useValueOptions,
): [number | undefined, SetValue<number>] {
  const [value, set] = useValue(resource, propertyURL, opts);

  if (value === undefined) {
    return [undefined, set];
  }

  return [valToNumber(value), set];
}

/** Reads an absent Boolean as false without writing a default. See {@link useValue} */
export function useBoolean(
  resource: Resource,
  propertyURL: string,
  opts?: useValueOptions,
): [boolean, SetValue<boolean>] {
  const [value, set] = useValue(resource, propertyURL, opts);

  if (value === undefined) {
    return [false, set];
  }

  return [valToBoolean(value), set];
}

// A document can finish loading before Loro's lazy WASM import. Both
// events can make these reads available, even without another edit.
function useLoroSnapshot<T>(
  resource: Resource,
  read: (stable: Resource) => T,
): T {
  const store = useStore();
  const subject = resource.subject;
  const stable = resource.stable;
  const subscribe = useCallback(
    (notify: () => void) => {
      const offResource = store.subscribe(subject, notify);
      const offReady = LoroLoader.onReady(notify);

      return () => {
        offResource();
        offReady();
      };
    },
    [store, subject],
  );
  const getSnapshot = () => read(stable);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Reactive creation timestamp (a `Date`) derived from the resource's genesis
 * certificate, with legacy fallbacks handled by {@link Resource.getCreatedAt}.
 * No commit fetch is required, and it survives a refresh.
 */
export function useCreatedAt(resource: Resource): Date | undefined {
  // Subscribe to the numeric timestamp so an unchanged snapshot stays equal.
  const ms = useLoroSnapshot(resource, r => r.getCreatedAt());

  return useMemo(() => (ms === undefined ? undefined : new Date(ms)), [ms]);
}

/**
 * Reactive creator derived from the resource's genesis certificate, with
 * legacy fallbacks handled by {@link Resource.getCreatedBy}. No commit fetch.
 */
export function useCreatedBy(resource: Resource): string | undefined {
  return useLoroSnapshot(resource, r => r.getCreatedBy());
}

/**
 * Gets or creates a Loro document for the resource. Returns undefined
 * if the resource is still loading.
 */
export function useLoroDoc(resource: Resource): LoroDoc | undefined {
  return useLoroSnapshot(resource, r =>
    r.loading ? undefined : r.getLoroDoc(),
  );
}

/**
 * Reactively tracks whether the Loro CRDT WASM module has finished
 * loading. Re-renders when it becomes ready.
 *
 * Use this to distinguish "the editor engine is still streaming in"
 * (transient — keep showing a spinner) from "the engine failed to
 * load" (terminal — show an error). Without it, a tab where the
 * `loro-crdt` WASM import failed leaves every `useLoroDoc` consumer
 * stuck on `undefined` forever with no signal as to why.
 */
export function useLoroReady(): boolean {
  return useSyncExternalStore(
    cb => LoroLoader.onReady(cb),
    () => LoroLoader.isLoaded(),
    () => LoroLoader.isLoaded(),
  );
}

/** Preferred way of using the store in a Component or Hook */
export function useStore(): Store {
  const store = useContext(StoreContext);

  if (store === undefined) {
    throw new Error(
      'Store is not found in react context. Have you wrapped your application in `<StoreContext.Provider value={new Store}>`?',
    );
  }

  return store;
}

/**
 * Checks if the current agent has the appropriate rights to edit this resource.
 * False too while that is not known: to refuse something, ask
 * {@link useWriteAccess}.
 */
export function useCanWrite(resource: Resource): boolean {
  return useWriteAccess(resource) === 'write';
}

/** What an agent may do with a resource: edit it, only add to it, or neither. */
export type WriteAccess = 'write' | 'append' | 'read';

/**
 * What the current agent may do with this resource. Undefined while that is
 * not known: nobody is signed in, or a resource above it that could grant a
 * right is not here.
 */
export function useWriteAccess(resource: Resource): WriteAccess | undefined {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const identity = agent?.subject;
  const target = resource.stable;
  const subject = resource.subject;
  const isNew = resource.new;
  const [revision, invalidate] = useState(0);
  const [grant, setGrant] = useState<{
    target: Resource;
    identity: string;
    subject: string;
    access: WriteAccess;
  }>();

  useEffect(() => {
    if (!identity || isNew || store.isDestroyed(subject)) return;

    let cancelled = false;
    const unsubscribers: (() => void)[] = [];

    const dependencies = new Set<string>();
    const consulted: (Resource | undefined)[] = [];

    const recheck = () => {
      if (cancelled) return;
      cancelled = true;
      invalidate(n => n + 1);
    };

    const watch = (key: string, input?: Resource) => {
      if (cancelled) return;
      dependencies.add(canonicalizeScheme(key));
      consulted.push(input);
      const previous = input && writeInputs(input);

      const changed = (next: Resource) => {
        if (!cancelled && writeInputs(next) !== previous) recheck();
      };

      unsubscribers.push(store.subscribe(key, changed));

      if (input) {
        unsubscribers.push(
          input.on(ResourceEvents.LocalChange, property => {
            if (!property || writeProperties.has(property)) changed(input);
          }),
        );
      }
    };

    unsubscribers.push(
      store.on(StoreEvents.ResourceRemoved, key => {
        if (!dependencies.has(canonicalizeScheme(key))) return;
        // There is no recheck for a destroyed resource.
        if (store.isDestroyed(subject)) setGrant(undefined);
        recheck();
      }),
    );

    // There is one permission walk for both React and non-React callers.
    // The effect only watches what the walk actually consulted.
    target.canWrite(identity, undefined, watch).then(
      ([allowed]) => {
        if (cancelled) return;
        const access = allowed
          ? 'write'
          : accessWithoutWrite(consulted, identity);
        setGrant(access && { target, identity, subject, access });
      },
      () => {
        if (!cancelled) setGrant(undefined);
      },
    );

    return () => {
      cancelled = true;
      unsubscribers.forEach(off => off());
    };
  }, [store, target, identity, subject, isNew, revision]);

  // A new local draft has no saved permission graph yet. While a recheck runs,
  // the last answer stands, but never for another resource or agent.
  if (!identity) return undefined;
  if (isNew) return 'write';

  return grant?.target === target &&
    grant.identity === identity &&
    grant.subject === subject
    ? grant.access
    : undefined;
}

/** What is left for `agent` when none of the `consulted` resources lets it
 * write. Undefined when one of them is missing or incomplete, or when none is
 * a drive that says who may write in it. */
function accessWithoutWrite(
  consulted: (Resource | undefined)[],
  agent: string,
): WriteAccess | undefined {
  const mayAppend = consulted.some(resource =>
    valToArray(resource?.get(APPEND_RIGHT) ?? []).some(
      granted =>
        typeof granted === 'string' &&
        (granted === instances.publicAgent || sameAgent(granted, agent)),
    ),
  );
  const known =
    consulted.every(
      resource =>
        resource?.isReady() && !resource.get(core.properties.incomplete),
    ) &&
    consulted.some(
      resource =>
        resource?.get(core.properties.write) !== undefined &&
        !resource.get(core.properties.parent),
    );

  if (!known) return undefined;

  return mayAppend ? 'append' : 'read';
}

const writeProperties = new Set<string>([
  core.properties.write,
  APPEND_RIGHT,
  core.properties.parent,
  'https://atomicdata.dev/properties/drive',
]);

function writeInputs(resource: Resource) {
  return JSON.stringify([
    resource.readState,
    ...Array.from(writeProperties, prop => resource.get(prop)),
  ]);
}

/**
 * The context must be provided by wrapping a high level React element in
 * `<StoreContext.Provider value={new Store}>My App</StoreContext.Provider>`
 */
export const StoreContext = createContext<Store | undefined>(undefined);

function useMemoizedOpts(
  opts: FetchOpts | undefined = {
    allowIncomplete: false,
    noWebSocket: false,
    newResource: false,
  },
): FetchOpts {
  return useMemo(
    () => ({
      drive: opts.drive,
      allowIncomplete: opts.allowIncomplete,
      noWebSocket: opts.noWebSocket,
      newResource: opts.newResource,
    }),
    [opts.drive, opts.allowIncomplete, opts.noWebSocket, opts.newResource],
  );
}

/** Immutable persistence status, independent from resource read readiness. */
export function useSaveState(resource: Resource) {
  const store = useStore();
  const stable = resource.__internalObject;
  const subscribe = useCallback(
    (callback: () => void) => store.subscribeSaveState(stable, callback),
    [store, stable],
  );
  const snapshot = useCallback(
    () => store.getSaveState(stable),
    [store, stable],
  );

  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
