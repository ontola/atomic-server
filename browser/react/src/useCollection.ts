import {
  Collection,
  CollectionBuilder,
  proxyCollection,
  QueryFilter,
  Resource,
  Store,
  StoreEvents,
} from '@tomic/lib';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useStore } from './hooks.js';

export type CollectionItemProps = { collection: Collection; index: number };
export type UseCollectionResult = {
  collection: Collection;
  /** Whether the collection has completed its initial fetch. */
  ready: boolean;
  invalidateCollection: () => Promise<void>;
  /**
   * Helper function for rendering a list of all a collections members.
   * @example
   * ```tsx
   * const List = () => {
   *  const { mapAll } = useCollection(queryFilter);
   *
   *  return (
   *    <ul>
   *    {mapAll((props) => (
   *      <li key={props.index}>
   *        <Item {...props}/>
   *      </li>
   *      ))}
   *    </ul>
   *  );
   * }
   *
   * const Item = ({ index, collection }) => {
   *  const member = useMemberFromCollection(collection, index);
   *
   *  return <div>{member.title}</div>;
   * }
   * ```
   */
  mapAll: <T>(func: (props: CollectionItemProps) => T) => T[];
};

export type UseCollectionOptions = {
  /** The max number of members on one page, defaults to 30 */
  pageSize?: number;
  /** URL of the server that should be queried. defaults to the store's serverURL */
  server?: string;
  /** Whether to include nested resources in the collection, defaults to false */
  includeNested?: boolean;
  /** Let the connected server sort and page the list instead of building every
   *  member locally, for lists that grow large (a chat). Defaults to false. */
  preferServer?: boolean;
};

/**
 * The last collection that finished loading, per store and query. A table (or
 * any list) that remounts, on back/forward say, starts from what it showed
 * last time instead of an empty collection that fills in a moment later. The
 * fresh collection still loads in the background and replaces it.
 */
const lastReadyCollections = new WeakMap<Store, Map<string, Collection>>();
const MAX_REMEMBERED_QUERIES = 40;

const rememberReady = (store: Store, identity: string, col: Collection) => {
  const remembered = lastReadyCollections.get(store) ?? new Map();
  remembered.delete(identity);
  remembered.set(identity, col);

  while (remembered.size > MAX_REMEMBERED_QUERIES) {
    remembered.delete(remembered.keys().next().value as string);
  }

  lastReadyCollections.set(store, remembered);
};

const buildCollection = (
  store: Store,
  server: string | undefined,
  {
    property,
    value,
    filters,
    sort_by,
    sort_desc,
    drive,
    aggregation,
    expression_filters,
  }: QueryFilter,
  pageSize?: number,
  includeNested?: boolean,
  preferServer?: boolean,
) => {
  const builder = new CollectionBuilder(store, server);

  if (property) builder.setProperty(property);
  if (value) builder.setValue(value);
  if (filters && filters.length > 0) builder.setFilters(filters);
  if (sort_by) builder.setSortBy(sort_by);
  if (sort_desc !== undefined) builder.setSortDesc(sort_desc);
  if (pageSize) builder.setPageSize(pageSize);
  if (includeNested) builder.setIncludeNested(includeNested);
  if (preferServer) builder.setPreferServer(true);
  // The local ClientDb index requires a drive scope; pass it through when the
  // caller provides one so the same query works offline, not only against the
  // server.
  if (drive) builder.setDrive(drive);
  if (aggregation?.aggregates.length) builder.setAggregation(aggregation);
  if (expression_filters?.length)
    builder.setExpressionFilters(expression_filters);

  return builder.build();
};

/**
 * Creates a collection resource that is rebuild when the query filter changes or `invalidateCollection` is called.
 * @param queryFilter
 * @param pageSize number of items per collection resource, defaults to 30.
 */
export function useCollection(
  queryFilter: QueryFilter,
  {
    pageSize = undefined,
    server = undefined,
    includeNested = false,
    preferServer = false,
  }: UseCollectionOptions = {},
): UseCollectionResult {
  const store = useStore();
  // A DID can move from the embedded node to its host while the query
  // stays mounted. Key the result by server, but leave an omitted override
  // undefined for CollectionBuilder to infer an HTTP parent's authority.
  const subscribe = useCallback(
    (notify: () => void) => {
      const offServer = store.on(StoreEvents.ServerURLChanged, notify);
      const offAgent = store.on(StoreEvents.AgentChanged, notify);
      const offDrive = store.on(StoreEvents.DriveChanged, notify);

      return () => {
        offServer();
        offAgent();
        offDrive();
      };
    },
    [store],
  );
  const getScope = () =>
    JSON.stringify([
      server ?? store.getServerUrl(),
      store.getAgent()?.subject,
      queryFilter.drive ?? store.getDrive(),
    ]);
  const scope = useSyncExternalStore(subscribe, getScope, getScope);
  // The cache and the effect use the same structural identity. Callers can
  // pass fresh array and object literals without restarting the query.
  const queryIdentity = JSON.stringify([
    queryFilter.property,
    queryFilter.value,
    queryFilter.drive,
    queryFilter.filters?.length ? queryFilter.filters : undefined,
    queryFilter.sort_by,
    queryFilter.sort_desc,
    queryFilter.aggregation?.aggregates.length
      ? queryFilter.aggregation
      : undefined,
    queryFilter.expression_filters?.length
      ? queryFilter.expression_filters
      : undefined,
    pageSize,
    server,
    scope,
    includeNested,
    preferServer,
  ]);
  const build = () =>
    buildCollection(
      store,
      server,
      queryFilter,
      pageSize,
      includeNested,
      preferServer,
    );
  const rebuild = useEffectEvent(build);

  // Build collection once, reuse on remount. Only rebuild when query params change.
  // The collection that is being (re)built lives in the ref; the one on screen
  // is state. They differ only while a remembered result is shown during the
  // background reload.
  const builtFor = useRef({ store, queryIdentity });
  const [remembered] = useState(() =>
    lastReadyCollections.get(store)?.get(queryIdentity),
  );
  const [collection, setCollection] = useState(() =>
    remembered ? proxyCollection(remembered) : build(),
  );
  // A remembered result is display-only. The effect starts its fresh read.
  const collectionRef = useRef<Collection | null>(
    remembered ? null : collection.__internalObject,
  );
  // `ready` resets during render when the query changes (not in the effect).
  // The grid renders `aria-busy={!ready}`; keeping the previous collection's
  // ready=true while the new fetch is in flight made tests (and AT) treat a
  // still-loading table as settled. Same-render reset also avoids
  // `react/set-state-in-effect`. A remembered result counts as ready: it has
  // rows to show.
  const [readyFor, setReadyFor] = useState(() =>
    remembered ? { store, queryIdentity } : undefined,
  );
  const ready =
    readyFor?.store === store && readyFor.queryIdentity === queryIdentity;
  if (readyFor && !ready) setReadyFor(undefined);

  const mapAll = useCallback(
    <T>(func: ({ index, collection }: CollectionItemProps) => T): T[] => {
      const list: T[] = [];

      for (let index = 0; index < collection.totalMembers; index++) {
        list.push(func({ index, collection }));
      }

      return list;
    },
    [collection],
  );

  useEffect(() => {
    // Reuse the collection from useState if it matches (first mount).
    // Rebuild when ANY query param changes — `sort_by` / `sort_desc` aren't
    // mutable on a Collection (they're baked into the page subject the
    // server returns), so a sort toggle has to construct a new one.
    let col = collectionRef.current;

    if (
      !col ||
      builtFor.current.store !== store ||
      builtFor.current.queryIdentity !== queryIdentity
    ) {
      col = rebuild().__internalObject;
      collectionRef.current = col;
      builtFor.current = { store, queryIdentity };
    }

    let cancelled = false;

    col.waitForReady().then(() => {
      if (cancelled) return;

      rememberReady(store, queryIdentity, col!);
      setCollection(proxyCollection(col!));
      setReadyFor({ store, queryIdentity });
    });

    return () => {
      cancelled = true;
    };
  }, [queryIdentity, store]);

  const invalidateCollection = useCallback(async () => {
    // Refresh the collection that is being loaded, not the one on screen. They
    // differ while a remembered result is shown during the background reload;
    // refreshing the remembered one would drop the change on the floor and the
    // fresh collection would settle on a snapshot from before it.
    const target = collectionRef.current;
    if (!target) return;

    await target.refresh();

    // Stale-write guard: a filter swap between when we kicked the
    // refresh and when it resolved would have replaced
    // `collectionRef.current` with a freshly-built Collection for the
    // new filter. Writing the OLD collection's proxy on top of that
    // would flip the UI back to the previous filter's data until the
    // next render. Only commit if this is still the active collection.
    if (collectionRef.current === target) {
      setCollection(proxyCollection(target));
    }
  }, []);

  // Live-membership bridge. Each store-level resource change runs through
  // `applyResourceChange`, which either:
  //   - decides the change is irrelevant to this filter (most events) →
  //     unchanged, no work
  //   - finds a member that no longer matches → strips it from the cached
  //     page in place, no fetch
  //   - sees a new-or-newly-matching subject → returns `'membership-stale'`
  //     and we trigger a `/query` refresh so the server-authoritative count
  //     and ordering land. Without that fall-back, locally tracking the
  //     count drifts past the server's actual page count and the table
  //     virtualizer asks for non-existent pages, flooding `/query` GETs.
  // The storm reduction is preserved: only collections whose filter matches
  // the change ever invalidate.
  useEffect(() => {
    if (!queryFilter.property || !queryFilter.value) return;
    let disposed = false;

    // Lazy resource materialization can emit an update while another component
    // renders. Apply collection updates after that render, never from inside it.
    const applyChange = (subject: string, resource?: Resource) => {
      // Capture hydration provenance now. By the microtask, the query has
      // finished assembling and later-page members look like new arrivals.
      if (collectionRef.current?.isAssemblingPage) return;
      queueMicrotask(() => {
        const col = collectionRef.current;
        if (disposed || !col) return;
        const result = col.applyResourceChange(subject, resource);

        if (result === 'membership-stale') {
          void invalidateCollection();
        } else if (result === 'member-removed' || result === 'member-added') {
          setCollection(proxyCollection(col));
        }
      });
    };

    const onResourceChange = (resource: Resource) => {
      applyChange(resource.subject, resource);
    };

    const unsubUpdated = store.on(
      StoreEvents.ResourceUpdated,
      onResourceChange,
    );

    // Also handle locally-created resources: `notifyResourceManuallyCreated`
    // (chatroom send, sidebar New Folder, etc.) fires immediately after
    // the local creation lands in the store — long before the
    // server-side SYNC_PUSH announces it. Routing it through
    // `applyResourceChange` lets the collection optimistically include
    // the new resource without waiting for a `/query` refresh, which
    // matters when the shared atomic-server is under load and SYNC_PUSH
    // would otherwise land outside the test's visibility window.
    const unsubCreated = store.on(
      StoreEvents.ResourceManuallyCreated,
      onResourceChange,
    );

    const unsubRemoved = store.on(StoreEvents.ResourceRemoved, subject => {
      applyChange(subject);
    });

    return () => {
      disposed = true;
      unsubUpdated();
      unsubCreated();
      unsubRemoved();
    };
  }, [
    store,
    queryIdentity,
    invalidateCollection,
    queryFilter.property,
    queryFilter.value,
  ]);

  return { collection, ready, invalidateCollection, mapAll };
}
