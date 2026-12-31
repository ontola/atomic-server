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
  useMemo,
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

/** Query fields in a fixed order, shared by the cache key and the request. */
function collectionFilter(q: QueryFilter): QueryFilter {
  return {
    property: q.property || undefined,
    value: q.value || undefined,
    filters: q.filters?.length ? q.filters : undefined,
    sort_by: q.sort_by || undefined,
    sort_desc: q.sort_desc,
    drive: q.drive || undefined,
    aggregation: q.aggregation?.aggregates.length ? q.aggregation : undefined,
    expression_filters: q.expression_filters?.length
      ? q.expression_filters
      : undefined,
    include_trashed: q.include_trashed || undefined,
  };
}

/** Loads a collection when its query changes. */
export function useCollection(
  queryFilter: QueryFilter,
  {
    pageSize,
    server,
    includeNested = false,
    preferServer = false,
  }: UseCollectionOptions = {},
): UseCollectionResult {
  const store = useStore();
  const filter = collectionFilter(queryFilter);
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
      filter.drive ?? store.getDrive(),
    ]);
  const scope = useSyncExternalStore(subscribe, getScope, getScope);
  const queryIdentity = JSON.stringify([
    filter,
    pageSize,
    server,
    scope,
    includeNested,
    preferServer,
  ]);
  // Each transition gets its own request, including A → B → A while B loads.
  const request = useMemo(
    () => ({ store, queryIdentity }),
    [store, queryIdentity],
  );

  const build = () => {
    const builder = new CollectionBuilder(store, server, filter)
      .setIncludeNested(includeNested)
      .setPreferServer(preferServer);

    if (pageSize) builder.setPageSize(pageSize);

    const fresh = builder.build().__internalObject;
    const remembered = lastReadyCollections.get(store)?.get(queryIdentity);
    if (remembered) fresh.startFrom(remembered);

    return fresh;
  };

  const rebuild = useEffectEvent(build);

  // The displayed collection may be a cached result. Refreshes and live
  // changes always target the fresh request, even while that result is shown.
  const [{ collection, readyFor }, setView] = useState(() => {
    const cached = lastReadyCollections.get(store)?.get(queryIdentity);

    return {
      collection: cached ? proxyCollection(cached) : build(),
      readyFor: cached ? request : undefined,
    };
  });
  const active = useRef(
    readyFor ? null : { request, collection: collection.__internalObject },
  );
  // A new proxy per change, so everything that reads the collection reads again.
  const show = useCallback(
    (col: Collection) =>
      setView(view => ({ ...view, collection: proxyCollection(col) })),
    [],
  );
  const ready = readyFor === request;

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
    if (active.current?.request !== request) {
      active.current = { request, collection: rebuild() };
    }

    const col = active.current.collection;
    let cancelled = false;
    // Not only this hook refreshes the collection: the store does after a bulk
    // sync, and the collection itself once its drive has synced.
    const offRefreshed = col.onRefreshed(() => show(col));

    col.waitForReady().then(() => {
      if (cancelled) return;

      rememberReady(request.store, request.queryIdentity, col);
      setView({ collection: proxyCollection(col), readyFor: request });
    });

    return () => {
      cancelled = true;
      offRefreshed();
    };
  }, [request, show]);

  // The refresh announces itself, see `onRefreshed` above.
  const invalidateCollection = useCallback(
    async () => active.current?.collection.refresh(),
    [],
  );

  useEffect(() => {
    if (!filter.property || !filter.value) return;
    let disposed = false;

    // Lazy resource materialization can emit an update while another component
    // renders. Apply collection updates after that render, never from inside it.
    const applyChange = (subject: string, resource?: Resource) => {
      // Capture hydration provenance now. By the microtask, the query has
      // finished assembling and later-page members look like new arrivals.
      const col = active.current?.collection;
      if (!col || col.isAssemblingPage) return;
      queueMicrotask(() => {
        if (disposed) return;
        const result = col.applyResourceChange(subject, resource);

        if (result === 'membership-stale') {
          void invalidateCollection();
        } else if (result === 'member-removed' || result === 'member-added') {
          show(col);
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

    // A local creation can reach the store before the server announces it.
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
    request,
    invalidateCollection,
    show,
    filter.property,
    filter.value,
  ]);

  return { collection, ready, invalidateCollection, mapAll };
}
