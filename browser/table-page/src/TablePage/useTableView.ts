import {
  commits,
  core,
  dataBrowser,
  JSONValue,
  Resource,
  unknownSubject,
  useArray,
  useBoolean,
  useCanWrite,
  useResource,
  useResources,
  useStore,
  useString,
  useValue,
} from '@tomic/react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useRequestedTableView } from './useRequestedTableView.js';
import { useResourceUIHost } from '@tomic/resource-ui/ResourceUIHost';
import type { TableExtension, TableTabs } from './TableExtension.js';
import {
  filterKey,
  parseFilterKey,
  type FilterOperator,
  type TableFilter,
} from './tableFiltering.js';
import {
  parseDerivedColumnSpecs,
  type DerivedColumnSpec,
} from './derivedColumns.js';
import { parseColumnOrder } from './columnOrder.js';
import { saveTableChange } from './tableSave.js';
import {
  parseAggregates,
  type GroupGranularity,
  type TableAggregate,
} from './tableAggregates.js';
import { parseRowActions, type RowActionSpec } from './rowActions.js';
import { parseQuickAdd, type QuickAddSpec } from './quickAdd.js';
import { TableSorting, DEFAULT_SORT_PROP } from './tableSorting.js';
import {
  ViewKind,
  DEFAULT_VIEW_KIND,
  appViewOf,
  catalogViewId,
  normalizeViewKind,
  VIEW_KIND_LABELS,
} from './tableViewKinds.js';
import {
  canChangeViewType,
  canDeleteView,
  nameAfterTypeChange,
  viewTypeKey,
} from './viewTypeChoice.js';
import {
  viewBindingPropVals,
  parseViewRendererReference,
  type ViewBindingSubjects,
  type ViewRendererReference,
} from './viewCatalog.js';

const DEFAULT_SORT: TableSorting = { prop: DEFAULT_SORT_PROP, sortDesc: false };

type SortAction =
  | { type: 'cycle'; property: string }
  | { type: 'hydrate'; prop: string; sortDesc: boolean };

/** Same 3-click cycle as the old `useTableSorting`, plus a hydrate action. */
function sortReducer(state: TableSorting, action: SortAction): TableSorting {
  if (action.type === 'hydrate') {
    return { prop: action.prop, sortDesc: action.sortDesc };
  }

  if (state.prop === action.property && state.sortDesc) {
    return DEFAULT_SORT;
  }

  if (state.prop === action.property) {
    return { ...state, sortDesc: true };
  }

  return { prop: action.property, sortDesc: false };
}

export interface UseTableViewResult {
  filters: TableFilter[];
  /** Adds an empty filter for a target (`filterKey`: a property subject, or
   *  `derived:<id>` for a computed column). No-op if one already exists. */
  addFilter: (key: string) => void;
  setFilterValue: (key: string, value: string) => void;
  setFilterOperator: (key: string, operator: FilterOperator) => void;
  removeFilter: (key: string) => void;
  clearFilters: () => void;
  sorting: TableSorting;
  setSortBy: (property: string) => void;
  /** The active View resource (or an unknown resource until one exists). */
  view: Resource;
  /** Configured column order (visible property subjects); empty = class default. */
  viewColumns: string[];
  /** Persist the column order/visibility to the active View (lazy-creates it). */
  setViewColumns: (columns: string[]) => void;
  /** The active View's name ('Default View' until renamed / created). */
  viewName: string;
  renameView: (name: string, subject?: string) => void;
  /** All saved View subjects of the table, in order (the tabs). */
  views: string[];
  visibleTabs: TableTabs;
  /** The active View subject (undefined until one exists). */
  activeView: string | undefined;
  /** Switch the active view, via the `?view=` search param. */
  setActiveView: (subject: string) => void;
  /** Create a new (empty) view of the given kind, link it, and switch to it. */
  createView: (
    kind?: ViewKind | string,
    label?: string,
    bindings?: ViewBindingSubjects,
    renderer?: ViewRendererReference | null,
    onSaved?: () => void,
  ) => void;
  /**
   * Change a view's renderer kind in place — only when another view of its
   * current type remains (#1806); otherwise a new view is added instead. A
   * default name ("All pieces", "Table") becomes the new type's `label`.
   */
  setViewKind: (
    subject: string,
    kind: ViewKind | string,
    label?: string,
    bindings?: ViewBindingSubjects,
    renderer?: ViewRendererReference | null,
    onSaved?: () => void,
  ) => void;
  /** Copy a view (its config) into a new "<name> copy" view and switch to it. */
  duplicateView: (subject: string) => void;
  /** Put the table's views in a new order (the tab order). */
  reorderViews: (views: string[]) => void;
  /** Remove a view from the table and destroy its resource. */
  deleteView: (subject: string) => void;
  /** Which renderer the active view uses ('table' until a View exists). */
  viewKind: ViewKind;
  /** Separate from the built-in renderer used as its offline fallback. */
  externalId?: string;
  /** Catalog bundle pinned when this saved View was created or changed. */
  viewRenderer: ViewRendererReference | undefined;
  /** Set when this view is rendered by an app rather than a built-in kind. */
  appView: string | undefined;
  /** For dashboard views: the Dashboard resource the tab shows. */
  viewDashboard: string | undefined;
  /**
   * The property this view arranges rows by: a SelectProperty (kanban), a date
   * property (calendar), or the start timestamp (timer).
   */
  viewGroupBy: string | undefined;
  /** Persist the group-by property to the active View (lazy-creates it). */
  setViewGroupBy: (property: string) => void;
  /** For timer views: the timestamp property holding each entry's end. */
  viewEndProp: string | undefined;
  /** Persist the end property to the active View (lazy-creates it). */
  setViewEndProp: (property: string) => void;
  /**
   * For timer views: whether starting an entry stops whatever else is running.
   * Defaults to true (one timer at a time) when the View has no stored value.
   */
  viewTimerExclusive: boolean;
  /** Persist the exclusivity toggle to the active View (lazy-creates it). */
  setViewTimerExclusive: (exclusive: boolean) => void;
  /** LocalizedText properties split into one column per language tag. */
  viewSplitLanguages: string[];
  /** Persist the split-language property list to the active View (lazy-creates it). */
  setViewSplitLanguages: (properties: string[]) => void;
  /**
   * The computed columns this view shows next to its stored ones — a duration,
   * a days-since. Pure configuration: see `derivedColumns.ts`.
   */
  viewDerivedColumns: DerivedColumnSpec[];
  /**
   * Whether the View has a derived-column list at all. An empty list is a
   * decision ("I removed the last one"); an absent one is silence, which is what
   * lets a timer view supply its Duration without ever writing config.
   */
  viewDerivedColumnsSet: boolean;
  /** Persist the derived columns to the active View (lazy-creates it). */
  setViewDerivedColumns: (specs: DerivedColumnSpec[]) => Promise<void>;
  /**
   * The display order of this view's columns, by key — property subjects for
   * stored columns, `derived:<id>` / `timer-action` for the ones a view adds.
   * Empty = the default order for the view kind.
   */
  viewColumnOrder: string[];
  /** Persist the column order to the active View (lazy-creates it). */
  setViewColumnOrder: (order: string[]) => void;
  /**
   * The statistics shown under the rows. The store computes them over every row
   * the view matches, so they are exact regardless of paging.
   */
  viewAggregates: TableAggregate[];
  /** Persist the statistics to the active View (lazy-creates it). */
  setViewAggregates: (aggregates: TableAggregate[]) => void;
  /**
   * The buttons this view puts on each row — "Watered", "Mark done", "+1".
   * Configuration, like the computed columns: a closed set of patches the store
   * can execute, never code. See `rowActions.ts`.
   */
  viewRowActions: RowActionSpec[];
  /** Persist the row actions to the active View (lazy-creates it). */
  setViewRowActions: (
    actions: RowActionSpec[],
    columnOrder?: string[],
  ) => Promise<void>;
  /**
   * The button this view offers for creating a row — "Log a feed", "Add item".
   * Undefined when the view offers none.
   */
  viewQuickAdd: QuickAddSpec | undefined;
  /** Persist the quick-add (undefined removes it). */
  setViewQuickAdd: (spec: QuickAddSpec | undefined) => Promise<void>;
  /** The property the statistics are broken down by, if any. */
  viewGroupByColumn: string | undefined;
  /** Persist the breakdown property (empty string clears it). */
  setViewGroupByColumn: (property: string) => void;
  /** How a date/timestamp breakdown column is bucketed. */
  viewGroupGranularity: GroupGranularity;
  /** Persist the bucket size of the breakdown. */
  setViewGroupGranularity: (granularity: GroupGranularity) => void;
}

/**
 * View-backed table state. Filters + sort live on the table's default View
 * resource (`view-filters` JSON, `view-sort-by`/`view-sort-desc`) so they
 * persist across reloads. Local React state is the live source for instant UI;
 * it's hydrated once from the View and then debounce-persisted back. The View
 * is lazily created on the first change (writers only) — until then a table
 * behaves exactly as before.
 */
/**
 * Parse a stored JSON value into a value-stable result: it only changes when
 * the stored shape does. Parsing hands back a fresh array/object every render,
 * so keying the memo on the serialized form stops downstream consumers (grid
 * context, collection queries, rendered bars) from re-rendering or re-querying
 * on every render of the table.
 */
function useStableParsed<P, T>(stored: unknown, parse: (raw: P) => T): T {
  const key = JSON.stringify(stored ?? null);

  // `parse` is a module-level function at every call site, so it is stable.
  return useMemo(() => parse(JSON.parse(key) as P), [key, parse]);
}

export function useTableView(
  table: Resource,
  /**
   * Which view to show, when the caller decides rather than the URL. A dashboard
   * embeds a table per block, so `?view=` — one param for the whole page —
   * cannot say which view each of them shows.
   */
  viewOverride?: string,
  /**
   * An embedded table never reads the host page's `?view=`: that param names a
   * view of the host's table, and for a dashboard block of its own table it is
   * the dashboard itself, which would render itself inside itself.
   */
  embedded = false,
  selectViews?: TableExtension['selectViews'],
): UseTableViewResult {
  const store = useStore();
  const canWrite = useCanWrite(table);
  const canWriteNow = useRef(canWrite);

  useLayoutEffect(() => {
    canWriteNow.current = canWrite;
  }, [canWrite]);

  const { navigate, reportError } = useResourceUIHost();
  const {
    requested,
    explicitView,
    activeViewParam,
    defaultViewSubject,
    views,
  } = useRequestedTableView(table, viewOverride, embedded);
  const viewResources = useResources(selectViews ? views : []);
  const selection = selectViews?.({
    views: views as string[],
    requested,
    explicit: explicitView,
    getView: subject =>
      viewResources.get(subject) ?? store.getResourceLoading(subject),
  });
  const activeView = selection ? selection.activeView : requested;
  const visibleTabs = {
    views: selection?.views ?? (views as string[]),
    hidden: selection?.hidden ?? new Set<string>(),
    activeView: selection ? selection.displayedView : activeView,
  };
  const view = useResource(activeView ?? unknownSubject);

  // The `?view=` the URL carries *now*, rather than as of the render that a
  // long-running action started in. Creating or duplicating a view writes to the
  // server before it switches tabs, and by the time that switch lands the person
  // may have picked a different tab themselves. Measured on a loaded machine:
  // adding an app view to a fresh table costs two sequential commits, a tab
  // click arrived while they were in flight, and the switch undid it 250ms
  // later, which is the one thing adding a way to look at rows must not do.
  const liveViewParam = useRef(activeViewParam);

  useEffect(() => {
    liveViewParam.current = activeViewParam;
  }, [activeViewParam]);

  // Reactive reads of the View's persisted config.
  const [viewName] = useString(view, core.properties.name);
  const [storedFilters] = useValue(view, dataBrowser.properties.viewFilters);
  const [storedSortBy] = useString(view, dataBrowser.properties.viewSortBy);
  const [storedSortDesc] = useBoolean(
    view,
    dataBrowser.properties.viewSortDesc,
  );
  const [storedColumns] = useArray(view, dataBrowser.properties.viewColumns);
  const [storedKind] = useString(view, dataBrowser.properties.viewKind);
  const [storedRenderer] = useValue(view, dataBrowser.properties.viewRenderer);
  const rawRenderer =
    storedRenderer ?? view.get(dataBrowser.properties.viewRenderer);
  const viewRenderer = useMemo(
    () => parseViewRendererReference(rawRenderer),
    [rawRenderer],
  );
  const [viewDashboard] = useString(view, dataBrowser.properties.viewDashboard);
  const [viewGroupBy] = useString(view, dataBrowser.properties.viewGroupBy);
  const [viewEndProp] = useString(view, dataBrowser.properties.viewEndProp);
  // Preserve absence here: unlike useBoolean's false fallback, an unset
  // timer-exclusive value means on.
  const [storedTimerExclusive] = useValue(
    view,
    dataBrowser.properties.viewTimerExclusive,
  );
  const [storedSplitLanguages] = useArray(
    view,
    dataBrowser.properties.viewSplitLanguages,
  );
  const [storedDerivedColumns] = useValue(
    view,
    dataBrowser.properties.viewDerivedColumns,
  );
  const [storedColumnOrder] = useValue(
    view,
    dataBrowser.properties.viewColumnOrder,
  );
  const [storedAggregates] = useValue(
    view,
    dataBrowser.properties.viewAggregates,
  );
  const [storedRowActions] = useValue(
    view,
    dataBrowser.properties.viewRowActions,
  );
  const [storedQuickAdd] = useValue(view, dataBrowser.properties.viewQuickAdd);
  const [storedGroupByColumn] = useString(
    view,
    dataBrowser.properties.viewGroupByColumn,
  );
  const [storedGroupGranularity] = useString(
    view,
    dataBrowser.properties.viewGroupGranularity,
  );

  // Parsing JSON hands back a fresh array every render, and this one reaches the
  // grid's context — so key it on the stored shape instead. Without it every
  // render of the table re-renders every cell.
  const viewDerivedColumns = useStableParsed(
    storedDerivedColumns,
    parseDerivedColumnSpecs,
  );

  // Value-stable for the same reason as the derived columns: this one is a
  // dependency of the rendered column list.
  const viewColumnOrder = useStableParsed(storedColumnOrder, parseColumnOrder);

  // Same reason: this feeds the collection query, and a fresh array every render
  // would rebuild the collection (and re-query) on every render.
  const viewAggregates = useStableParsed(storedAggregates, parseAggregates);

  // Same reason as the aggregates: this reaches the rendered column list, and a
  // fresh array every render would remount every action button.
  const viewRowActions = useStableParsed(storedRowActions, parseRowActions);

  // Serialized dep, like the rest of the JSON config: this reaches the rendered
  // bar, and a fresh object every render would remount it.
  const viewQuickAdd = useStableParsed(storedQuickAdd, parseQuickAdd);

  const [filters, setFilters] = useState<TableFilter[]>([]);
  const [sorting, dispatchSort] = useReducer(sortReducer, DEFAULT_SORT);
  const latestConfigRef = useRef<
    | {
        table: Resource;
        activeView: string | undefined;
        filters: TableFilter[];
        sorting: TableSorting;
      }
    | undefined
  >(undefined);

  useLayoutEffect(() => {
    latestConfigRef.current = { table, activeView, filters, sorting };
  }, [table, activeView, filters, sorting]);

  // --- Hydrate from the active View; re-hydrates whenever it changes. ---
  // Tracks which view's config the local state currently mirrors.
  const hydratedForRef = useRef<{ table: Resource; key: string } | undefined>(
    undefined,
  );
  const lastPersistedRef = useRef<string>('');
  /** True while lazily creating the View that will hold local state. */
  const creatingViewRef = useRef<
    | {
        table: Resource;
        promise: Promise<Resource>;
        view: { subject: string | undefined };
      }
    | undefined
  >(undefined);
  // A failed first link is already visible locally. Retry that same View's
  // table commit instead of creating another View or losing its local draft.
  const pendingInitialLinksRef = useRef(
    new WeakMap<Resource, { view: Resource; save?: Promise<void> }>(),
  );

  useEffect(() => {
    const key = activeView ?? '__none__';

    if (
      hydratedForRef.current &&
      hydratedForRef.current.table === table &&
      hydratedForRef.current.key === key
    ) {
      return;
    }

    // Mid-creation of the View that is about to hold local state — see
    // `ensureView`. Reading it now would hydrate from a View whose config
    // hasn't been written yet and wipe the change that caused the creation.
    const creating = creatingViewRef.current;

    if (
      creating &&
      creating.table === table &&
      (!activeView || activeView === creating.view.subject)
    ) {
      return;
    }

    // No View yet — start from defaults. Seed `lastPersistedRef` with the
    // empty baseline so merely opening the table does NOT eagerly create a
    // View; only a real filter/sort change does.
    if (!activeView) {
      setFilters([]);
      dispatchSort({
        type: 'hydrate',
        prop: DEFAULT_SORT.prop,
        sortDesc: DEFAULT_SORT.sortDesc,
      });
      lastPersistedRef.current = JSON.stringify({
        filters: [],
        sort: DEFAULT_SORT,
      });
      hydratedForRef.current = { table, key };

      return;
    }

    // Read straight from the resource, not the `useValue`/`useString` hook
    // results: those update a render LATE when the active view switches, so a
    // switch-back would hydrate from the previous view's (stale) values and
    // then lock out the correct re-hydration. `view.get` reflects the resource
    // synchronously, and resources load atomically (so a present `name` means
    // every prop is loaded). The hook results stay in the dep array to re-run
    // this effect once the view's data arrives.
    const loadedName = view.get(core.properties.name);

    if (loadedName === undefined) {
      return;
    }

    const rawFilters = view.get(dataBrowser.properties.viewFilters);
    const rawSortBy = view.get(dataBrowser.properties.viewSortBy) as
      | string
      | undefined;
    const rawSortDesc = view.get(dataBrowser.properties.viewSortDesc) as
      | boolean
      | undefined;

    const initialFilters = Array.isArray(rawFilters)
      ? (rawFilters as unknown as TableFilter[])
      : [];
    // Views saved before `sortOrder` became the default persisted `createdAt`
    // as their sort. That was the old default — not a user choice (createdAt
    // isn't a column) — and `sortOrder` sorts identically via its createdAt
    // fallback, so normalize. Keeps positional row insertion working on old
    // tables.
    const normalizedSortBy =
      rawSortBy === commits.properties.createdAt
        ? DEFAULT_SORT.prop
        : rawSortBy;
    const initialSort: TableSorting = normalizedSortBy
      ? { prop: normalizedSortBy, sortDesc: !!rawSortDesc }
      : DEFAULT_SORT;

    setFilters(initialFilters);
    dispatchSort({
      type: 'hydrate',
      prop: initialSort.prop,
      sortDesc: initialSort.sortDesc,
    });
    lastPersistedRef.current = JSON.stringify({
      filters: initialFilters,
      sort: initialSort,
    });
    hydratedForRef.current = { table, key };
  }, [
    activeView,
    viewName,
    storedFilters,
    storedSortBy,
    storedSortDesc,
    table,
  ]);

  // --- View creation / linking. ---
  /**
   * The Dashboard a dashboard view shows. A child of the table, so the two
   * travel together; a first-class resource, so a Drive page can still embed
   * it. Empty on creation: the page itself is the editor.
   */
  const createDashboardResource = useCallback(
    async (name: string): Promise<Resource> => {
      const dashboard = await store.newResource({
        parent: table.subject,
        isA: dataBrowser.classes.dashboard,
        propVals: { [core.properties.name]: name },
      });
      await dashboard.save();

      return dashboard;
    },
    [store, table],
  );

  /** Save a View under the table, link it, and optionally make it the default. */
  const saveNewView = useCallback(
    async (
      propVals: Record<string, JSONValue>,
      makeDefault: boolean,
      onCreated?: (view: Resource) => void,
    ): Promise<Resource> => {
      const created = await store.newResource({
        parent: table.subject,
        isA: dataBrowser.classes.view,
        propVals,
      });
      onCreated?.(created);
      await created.save();
      await table.push(
        dataBrowser.properties.tableViews,
        [created.subject],
        true,
      );

      if (makeDefault) {
        await table.set(
          dataBrowser.properties.tableDefaultView,
          created.subject,
        );
      }

      try {
        await saveTableChange(table);
      } catch (error) {
        if (makeDefault) {
          pendingInitialLinksRef.current.set(table, { view: created });
        }

        throw error;
      }

      return created;
    },
    [store, table],
  );

  const createViewResource = useCallback(
    async (
      name: string,
      kind: ViewKind | string = DEFAULT_VIEW_KIND,
      onCreated?: (view: Resource) => void,
      bindings?: ViewBindingSubjects,
      renderer?: ViewRendererReference | null,
    ): Promise<Resource> => {
      // A single add can first materialize the implicit Table tab. Read the
      // current parent here so the second save cannot replace that default.
      let isFirst =
        !table.getSubjects(dataBrowser.properties.tableViews).length &&
        !table.get(dataBrowser.properties.tableDefaultView);

      if (kind === 'dashboard' && isFirst) {
        // The first saved view replaces the implicit "Default View" tab and
        // becomes what the table opens on. A dashboard must be neither: the
        // rows keep their tab and stay the default, so materialize that view
        // first, exactly as adding a filter to it would have.
        await saveNewView(
          {
            [core.properties.name]: 'Default View',
            [dataBrowser.properties.viewKind]: DEFAULT_VIEW_KIND,
          },
          true,
        );
        isFirst = false;
      }

      const propVals: Record<string, JSONValue> = {
        [core.properties.name]: name,
        [dataBrowser.properties.viewKind]: kind,
        ...viewBindingPropVals(bindings ?? {}),
        ...(renderer
          ? { [dataBrowser.properties.viewRenderer]: renderer }
          : {}),
      };

      if (kind === 'dashboard') {
        const tableName = (table.get(core.properties.name) as string) ?? '';
        const dashboard = await createDashboardResource(
          tableName ? `${tableName} dashboard` : name,
        );
        propVals[dataBrowser.properties.viewDashboard] = dashboard.subject;
      }

      return saveNewView(propVals, isFirst, onCreated);
    },
    [table, createDashboardResource, saveNewView],
  );

  /**
   * Switches the active view by rewriting `?view=`. Picking a tab is a
   * navigation, so it pushes history; the programmatic switches below (after
   * creating or deleting a view) replace instead, so Back doesn't return to a
   * view that no longer exists or that the user never chose.
   */
  const goToView = useCallback(
    (subject: string | undefined, replace: boolean) => {
      void navigate({
        // `.` keeps us on this resource; only the search param changes.
        to: '.',
        search: prev => ({ ...prev, view: subject, addView: undefined }),
        replace,
      });
    },
    [navigate],
  );

  const setActiveView = useCallback(
    (subject: string) => {
      // Written here, in the tick the tab was clicked in. The effect above only
      // lands on the next render, and a switch queued before this click may
      // resolve in between and has to be able to see that it lost.
      liveViewParam.current = subject;
      goToView(subject, false);
    },
    [goToView],
  );

  /**
   * Switch to a view this code has just made, unless the person has chosen
   * another tab while it was being written. Theirs is the later intent, and a
   * `replace` navigation would take it away without a trace in history.
   *
   * `from` is the `?view=` read before the writes started, so "unchanged" and
   * "changed back to where it was" are deliberately the same case.
   */
  const goToCreatedView = useCallback(
    (subject: string, from: string | undefined) => {
      if (liveViewParam.current !== from) {
        return;
      }

      goToView(subject, true);
    },
    [goToView],
  );

  const createView = useCallback(
    (
      kind: ViewKind | string = DEFAULT_VIEW_KIND,
      label?: string,
      bindings?: ViewBindingSubjects,
      renderer?: ViewRendererReference | null,
      onSaved?: () => void,
    ) => {
      void (async () => {
        const from = liveViewParam.current;

        // A table with no saved views shows one implicit Table tab, and that
        // tab disappears the moment a real view exists. So adding a Calendar,
        // a Kanban or an app to a fresh table would take the table away — the
        // one thing an extra way of looking at rows must never do. Give it back
        // explicitly first. A dashboard does this itself in `createViewResource`.
        if (
          kind !== DEFAULT_VIEW_KIND &&
          kind !== 'dashboard' &&
          views.length === 0 &&
          !defaultViewSubject
        ) {
          await createViewResource(
            VIEW_KIND_LABELS[DEFAULT_VIEW_KIND],
            DEFAULT_VIEW_KIND,
          );
        }

        // Named after its kind ("Table" / "Kanban" / …), or after the app,
        // whose subject would be a meaningless tab title.
        const created = await createViewResource(
          label ?? VIEW_KIND_LABELS[kind as ViewKind],
          kind,
          undefined,
          bindings,
          renderer,
        );
        onSaved?.();
        goToCreatedView(created.subject, from);
      })().catch(error => reportError(error));
    },
    [
      createViewResource,
      views.length,
      defaultViewSubject,
      goToCreatedView,
      reportError,
    ],
  );

  // --- Persist (debounced) whenever the local config changes post-hydration. ---
  const ensureView = useCallback(async (): Promise<Resource | undefined> => {
    if (!canWriteNow.current) return;

    const preserveCreatedDraft = (created: Resource) => {
      const current = latestConfigRef.current;

      if (
        current &&
        current.table === table &&
        (!current.activeView || current.activeView === created.subject)
      ) {
        hydratedForRef.current = { table, key: created.subject };
      }
    };

    const pendingLink = pendingInitialLinksRef.current.get(table);
    const targetSubject = activeView ?? pendingLink?.view.subject;

    if (targetSubject) {
      const agent = store.getAgent()?.subject;
      const target = await store.getResource(targetSubject);
      const canUseTarget = () =>
        canWriteNow.current &&
        agent === store.getAgent()?.subject &&
        (table
          .getSubjects(dataBrowser.properties.tableViews)
          .includes(targetSubject) ||
          table.get(dataBrowser.properties.tableDefaultView) ===
            targetSubject) &&
        target.isReady() &&
        target.get(core.properties.parent) === table.subject;

      if (!canUseTarget()) return;

      if (pendingLink?.view === target) {
        // Concurrent configuration writes share this retry. A completion for
        // an older attempt must not discard a newer table's pending link.
        const retry = (pendingLink.save ??= saveTableChange(table));

        try {
          await retry;

          if (pendingInitialLinksRef.current.get(table) === pendingLink) {
            pendingInitialLinksRef.current.delete(table);
          }
        } finally {
          if (pendingLink.save === retry) pendingLink.save = undefined;
        }

        if (!canUseTarget()) return;
        preserveCreatedDraft(target);
      }

      return target;
    }

    // Creating the View flips `activeView` from undefined to its subject, which
    // trips the hydrate effect below — and it reads the View BEFORE the caller
    // has written the config that prompted the creation, hydrating local state
    // back to empty and dropping the change. This View exists precisely to hold
    // what's already in local state, so hydration must not run for it at all.
    //
    // The flag is raised synchronously, before the first await: the re-render
    // can land midway through `createViewResource`, so marking it hydrated
    // afterwards is already too late. Without this, adding the first filter to
    // a table silently lost it whenever the re-render won that race.
    // Share the initial creation across callers until the table link is saved.
    // A late completion for another table must not clear the current promise.
    let creating = creatingViewRef.current;

    if (!creating || creating.table !== table) {
      const pendingView = { subject: undefined as string | undefined };
      const promise = createViewResource(
        'Default View',
        DEFAULT_VIEW_KIND,
        created => {
          pendingView.subject = created.subject;
        },
      );
      creating = { table, promise, view: pendingView };
      creatingViewRef.current = creating;
    }

    const promise = creating.promise;

    try {
      const created = await promise;
      preserveCreatedDraft(created);

      return created;
    } catch (error) {
      const failedLink = pendingInitialLinksRef.current.get(table);

      if (failedLink && failedLink.view.subject === creating.view.subject) {
        // Keep the unsaved baseline and the latest draft. Hydration skipped
        // this locally linked View while its first commit was in flight.
        preserveCreatedDraft(failedLink.view);
      }

      throw error;
    } finally {
      if (creatingViewRef.current?.promise === promise) {
        creatingViewRef.current = undefined;
      }
    }
  }, [activeView, store, table, createViewResource]);

  useEffect(() => {
    if (
      !hydratedForRef.current ||
      hydratedForRef.current.table !== table ||
      hydratedForRef.current.key !== (activeView ?? '__none__') ||
      !canWrite
    ) {
      return;
    }

    const snapshot = JSON.stringify({ filters, sort: sorting });

    if (snapshot === lastPersistedRef.current) {
      return;
    }

    const timer = setTimeout(() => {
      void (async () => {
        const v = await ensureView();

        if (!v) {
          return;
        }

        // Creating the initial View can await two commits. Edits made during
        // that wait already render locally but cannot queue another persist
        // until hydration owns the new View. Save the latest committed draft
        // for this View, never a newer draft belonging to another table/tab.
        const current = latestConfigRef.current;
        const config =
          current &&
          current.table === table &&
          (current.activeView === v.subject ||
            (!activeView && !current.activeView))
            ? { filters: current.filters, sort: current.sorting }
            : { filters, sort: sorting };

        // `false` = skip the client-side property fetch; the server validates
        // the commit against its (locally-seeded) property definitions.
        await v.set(dataBrowser.properties.viewFilters, config.filters, false);
        await v.set(dataBrowser.properties.viewSortBy, config.sort.prop, false);
        await v.set(
          dataBrowser.properties.viewSortDesc,
          config.sort.sortDesc,
          false,
        );
        await v.save();
        const owner = latestConfigRef.current;

        if (
          owner &&
          owner.table === table &&
          (owner.activeView === v.subject || (!activeView && !owner.activeView))
        ) {
          lastPersistedRef.current = JSON.stringify(config);
        }
      })().catch(error => {
        // Never swallow this: a filter or sort that fails to persist is silently
        // lost on the next reload, and the user has no way to know.
        console.error('Could not persist the view configuration:', error);
      });
    }, 600);

    return () => clearTimeout(timer);
  }, [filters, sorting, canWrite, ensureView, store, table, activeView]);

  // --- Filter mutators (same shape as the old `useTableFilters`). ---
  // Keyed by `filterKey`: a property subject, or `derived:<id>` for a constraint
  // on a computed column. One key keeps every setter working for both kinds.
  const addFilter = useCallback((key: string) => {
    setFilters(prev =>
      prev.some(f => filterKey(f) === key)
        ? prev
        : [
            ...prev,
            {
              ...parseFilterKey(key),
              // A computed column's value is a number, so the useful default is
              // a comparison rather than equality.
              operator: key.startsWith('derived:')
                ? ('gte' as FilterOperator)
                : ('eq' as FilterOperator),
              value: '',
            },
          ],
    );
  }, []);

  const setFilterValue = useCallback((key: string, value: string) => {
    setFilters(prev =>
      prev.map(f => (filterKey(f) === key ? { ...f, value } : f)),
    );
  }, []);

  const setFilterOperator = useCallback(
    (key: string, operator: FilterOperator) => {
      setFilters(prev =>
        prev.map(f => (filterKey(f) === key ? { ...f, operator } : f)),
      );
    },
    [],
  );

  const removeFilter = useCallback((key: string) => {
    setFilters(prev => prev.filter(f => filterKey(f) !== key));
  }, []);

  const clearFilters = useCallback(() => setFilters([]), []);

  const setSortBy = useCallback((property: string) => {
    dispatchSort({ type: 'cycle', property });
  }, []);

  // --- Column order/visibility + name. Persisted immediately (discrete
  // actions), lazy-creating the View like the filter/sort path. ---
  /**
   * Run `write` against the captured View (lazy-creating it) and await its save.
   */
  const persistView = useCallback(
    async (write: (view: Resource) => void | Promise<void>) => {
      const v = await ensureView();
      if (!v) throw new Error('The table view is unavailable for editing.');

      await write(v);
      await saveTableChange(v);
    },
    [ensureView],
  );
  const withView = useCallback(
    (write: (view: Resource) => void | Promise<void>) => {
      void persistView(write).catch(() => undefined);
    },
    [persistView],
  );

  const setViewColumns = useCallback(
    (columns: string[]) =>
      withView(v => v.set(dataBrowser.properties.viewColumns, columns, false)),
    [withView],
  );

  const renameView = useCallback(
    (name: string, subject?: string) => {
      if (!subject) {
        withView(v => v.set(core.properties.name, name, false));

        return;
      }

      if (!canWrite || !name.trim()) {
        return;
      }

      const initiatingAgent = store.getAgent()?.subject;

      void (async () => {
        const canRename = () =>
          canWriteNow.current &&
          store.getAgent()?.subject === initiatingAgent &&
          table.getArray(dataBrowser.properties.tableViews).includes(subject);

        if (!canRename()) {
          return;
        }

        const target = await store.getResource(subject);

        // Loading can outlive a tab removal or move. Check the current table
        // list and the loaded owner before changing the captured target.
        if (
          !canRename() ||
          !target.isReady() ||
          target.get(core.properties.parent) !== table.subject
        ) {
          return;
        }

        await target.set(core.properties.name, name.trim(), false);

        if (canRename()) {
          await target.save();
        }
      })().catch(() => undefined);
    },
    [withView, canWrite, table, store],
  );

  const setViewGroupBy = useCallback(
    (property: string) =>
      withView(v => v.set(dataBrowser.properties.viewGroupBy, property, false)),
    [withView],
  );

  const setViewEndProp = useCallback(
    (property: string) =>
      withView(v => v.set(dataBrowser.properties.viewEndProp, property, false)),
    [withView],
  );

  const setViewTimerExclusive = useCallback(
    (exclusive: boolean) =>
      withView(v =>
        v.set(dataBrowser.properties.viewTimerExclusive, exclusive, false),
      ),
    [withView],
  );

  const setViewSplitLanguages = useCallback(
    (splitProperties: string[]) =>
      withView(v =>
        v.set(
          dataBrowser.properties.viewSplitLanguages,
          splitProperties,
          false,
        ),
      ),
    [withView],
  );

  const setViewDerivedColumns = useCallback(
    (specs: DerivedColumnSpec[]) =>
      persistView(v =>
        v.set(dataBrowser.properties.viewDerivedColumns, specs, false),
      ),
    [persistView],
  );

  const setViewColumnOrder = useCallback(
    (order: string[]) =>
      withView(v =>
        v.set(dataBrowser.properties.viewColumnOrder, order, false),
      ),
    [withView],
  );

  const setViewAggregates = useCallback(
    (aggregates: TableAggregate[]) =>
      withView(v =>
        v.set(dataBrowser.properties.viewAggregates, aggregates, false),
      ),
    [withView],
  );

  const setViewRowActions = useCallback(
    (actions: RowActionSpec[], columnOrder?: string[]) =>
      persistView(async v => {
        await v.set(dataBrowser.properties.viewRowActions, actions, false);
        if (columnOrder)
          await v.set(
            dataBrowser.properties.viewColumnOrder,
            columnOrder,
            false,
          );
      }),
    [persistView],
  );

  const setViewQuickAdd = useCallback(
    (spec: QuickAddSpec | undefined) =>
      persistView(async v => {
        if (spec === undefined) {
          v.remove(dataBrowser.properties.viewQuickAdd);
        } else {
          // Validated (no `false`): the property fetch is what records the JSON
          // datatype tag, without which a plain object is stored as a string.
          await v.set(dataBrowser.properties.viewQuickAdd, spec as never);
        }
      }),
    [persistView],
  );

  const setViewGroupByColumn = useCallback(
    (property: string) =>
      withView(v =>
        v.set(dataBrowser.properties.viewGroupByColumn, property, false),
      ),
    [withView],
  );

  const setViewGroupGranularity = useCallback(
    (granularity: GroupGranularity) =>
      withView(v =>
        v.set(dataBrowser.properties.viewGroupGranularity, granularity, false),
      ),
    [withView],
  );

  /** Each saved view's type, read as the tabs show it right now. */
  const readViewTypes = useCallback(
    (): Map<string, string> =>
      new Map(
        (views as string[]).map(s => [
          s,
          viewTypeKey(
            store.getResourceLoading(s).get(dataBrowser.properties.viewKind) as
              | string
              | undefined,
          ),
        ]),
      ),
    [views, store],
  );

  const setViewKind = useCallback(
    (
      subject: string,
      kind: ViewKind | string,
      label?: string,
      bindings?: ViewBindingSubjects,
      renderer?: ViewRendererReference | null,
      onSaved?: () => void,
    ) => {
      const typesBySubject = readViewTypes();

      // Changing the only view of a type makes that type unreachable — for
      // the last table view, the rows' own layout. Add a view instead and
      // leave this one as it is (#1806).
      if (!canChangeViewType(subject, typesBySubject)) {
        createView(kind, label, bindings, renderer, onSaved);

        return;
      }

      void (async () => {
        const v = store.getResourceLoading(subject);
        const fromType = typesBySubject.get(subject)!;
        const fromApp = appViewOf(fromType);
        const newName = nameAfterTypeChange(
          v.get(core.properties.name) as string | undefined,
          fromType,
          label ?? VIEW_KIND_LABELS[normalizeViewKind(kind)],
          fromApp ? store.getResourceLoading(fromApp).title : undefined,
        );

        await v.set(dataBrowser.properties.viewKind, kind, false);

        if (newName !== undefined) {
          await v.set(core.properties.name, newName, false);
        }

        if (bindings !== undefined) {
          const groupBy =
            bindings.start ??
            bindings.groupBy ??
            bindings.date ??
            bindings.status;
          await v.set(dataBrowser.properties.viewGroupBy, groupBy, false);
          await v.set(dataBrowser.properties.viewEndProp, bindings.end, false);
        }

        if (renderer !== undefined) {
          await v.set(
            dataBrowser.properties.viewRenderer,
            renderer ?? undefined,
            false,
          );
        }

        // Switching an existing tab to a dashboard needs one to show; keep
        // any it already names, so switching away and back loses nothing.
        if (
          kind === 'dashboard' &&
          !v.get(dataBrowser.properties.viewDashboard)
        ) {
          const tableName = (table.get(core.properties.name) as string) ?? '';
          const dashboard = await createDashboardResource(
            tableName ? `${tableName} dashboard` : 'Dashboard',
          );
          await v.set(
            dataBrowser.properties.viewDashboard,
            dashboard.subject,
            false,
          );
        }

        await v.save();
        onSaved?.();
      })().catch(error => reportError(error));
    },
    [
      store,
      table,
      createDashboardResource,
      createView,
      readViewTypes,
      reportError,
    ],
  );

  const duplicateView = useCallback(
    (subject: string) => {
      void (async () => {
        const from = liveViewParam.current;
        const src = store.getResourceLoading(subject);
        const srcName = (src.get(core.properties.name) as string) ?? 'View';

        // Copy the source config; only include props that are actually set so
        // we don't write `undefined` values onto the copy.
        const propVals: Record<string, JSONValue> = {
          [core.properties.name]: `${srcName} copy`,
          [dataBrowser.properties.viewKind]:
            (src.get(dataBrowser.properties.viewKind) as string) ??
            DEFAULT_VIEW_KIND,
        };

        for (const prop of [
          dataBrowser.properties.viewFilters,
          dataBrowser.properties.viewSortBy,
          dataBrowser.properties.viewSortDesc,
          dataBrowser.properties.viewColumns,
          dataBrowser.properties.viewGroupBy,
          dataBrowser.properties.viewEndProp,
          dataBrowser.properties.viewRenderer,
          dataBrowser.properties.viewTimerExclusive,
          dataBrowser.properties.viewSplitLanguages,
          dataBrowser.properties.viewDerivedColumns,
          dataBrowser.properties.viewColumnOrder,
          dataBrowser.properties.viewAggregates,
          dataBrowser.properties.viewRowActions,
          dataBrowser.properties.viewQuickAdd,
          dataBrowser.properties.viewGroupByColumn,
          dataBrowser.properties.viewGroupGranularity,
        ]) {
          const value = src.get(prop);

          if (value !== undefined) {
            propVals[prop] = value as JSONValue;
          }
        }

        const created = await store.newResource({
          parent: table.subject,
          isA: dataBrowser.classes.view,
          propVals,
        });
        await created.save();
        await table.push(
          dataBrowser.properties.tableViews,
          [created.subject],
          true,
        );
        await table.save();
        goToCreatedView(created.subject, from);
      })().catch(() => undefined);
    },
    [store, table, goToCreatedView],
  );

  const deleteView = useCallback(
    (subject: string) => {
      // The last table view stays while other views exist: without it the
      // rows' own layout is gone (#1806). The tab menu disables this too.
      if (!canDeleteView(subject, readViewTypes())) {
        return;
      }

      void (async () => {
        const next = (views as string[]).filter(v => v !== subject);
        await table.set(dataBrowser.properties.tableViews, next, false);

        // The default view must not dangle at a deleted subject.
        if (defaultViewSubject === subject) {
          await table.set(
            dataBrowser.properties.tableDefaultView,
            next[0] ?? '',
            false,
          );
        }

        await table.save();

        // Switch off the deleted tab before destroying it.
        if (activeView === subject) {
          goToView(next[0], true);
        }

        await store.getResourceLoading(subject).destroy();
      })().catch(() => undefined);
    },
    [views, table, defaultViewSubject, activeView, store, readViewTypes],
  );

  const reorderViews = useCallback(
    (next: string[]) => {
      void (async () => {
        await table.set(dataBrowser.properties.tableViews, next, false);
        await table.save();
      })().catch(() => undefined);
    },
    [table],
  );

  return {
    filters,
    addFilter,
    setFilterValue,
    setFilterOperator,
    removeFilter,
    clearFilters,
    sorting,
    setSortBy,
    view,
    viewColumns: Array.isArray(storedColumns)
      ? (storedColumns as string[])
      : [],
    setViewColumns,
    viewName: viewName ?? 'Default View',
    renameView,
    views: views as string[],
    visibleTabs,
    activeView,
    setActiveView,
    createView,
    setViewKind,
    duplicateView,
    reorderViews,
    deleteView,
    viewKind: normalizeViewKind(storedKind),
    externalId: catalogViewId(storedKind),
    viewRenderer,
    appView: appViewOf(storedKind),
    viewDashboard,
    viewGroupBy,
    setViewGroupBy,
    viewEndProp,
    setViewEndProp,
    viewTimerExclusive:
      storedTimerExclusive === undefined ? true : !!storedTimerExclusive,
    setViewTimerExclusive,
    viewSplitLanguages: Array.isArray(storedSplitLanguages)
      ? (storedSplitLanguages as string[])
      : [],
    setViewSplitLanguages,
    viewDerivedColumns,
    viewDerivedColumnsSet: Array.isArray(storedDerivedColumns),
    setViewDerivedColumns,
    viewColumnOrder,
    setViewColumnOrder,
    viewAggregates,
    setViewAggregates,
    viewRowActions,
    setViewRowActions,
    viewQuickAdd,
    setViewQuickAdd,
    viewGroupByColumn: storedGroupByColumn || undefined,
    setViewGroupByColumn,
    viewGroupGranularity: (storedGroupGranularity as GroupGranularity) || 'day',
    setViewGroupGranularity,
  };
}
