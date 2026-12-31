import { isNumber } from './datatypes.js';
import { enableLoro } from './loro-loader.js';
import { Collections, collections } from './ontologies/collections.js';
import { Resource, normalizeLoroChangeTimestampMs } from './resource.js';
import { decodeB64 } from './base64.js';
import { decodeGenesisCert } from './genesis.js';
import { GENESIS, properties } from './urls.js';
import type { Store } from './store.js';
import { commits } from './ontologies/commits.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { isCommitSubject } from './commit.js';
import { canonicalizeScheme, isAtomicIdentifier } from './subject.js';
import { core } from './ontologies/core.js';
import { withDeadline } from './withDeadline.js';
import {
  pageClock,
  recordClientOp,
  sincePageClock,
  type ClientOpBreakdown,
} from './client-telemetry.js';

/** Where a page load's time went: the parts {@link Collection} measures. */
type LoadParts = Required<
  Pick<ClientOpBreakdown, 'server' | 'local' | 'queue'>
>;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Strips `did:ad:commit:` subjects from a member list. Commit resources don't
 * have user-facing properties like `parent` or `messages`, but a hydration
 * bug elsewhere can register the committed-resource's atoms under the commit
 * subject (importing a Commit's `loroUpdate` field into the Commit's own
 * propvals). Filtering at the collection-iterator boundary keeps the leak
 * from showing up in chatroom message lists, sidebar children, table rows,
 * etc., regardless of whether the corruption came from the local or server-
 * side index. The proper fix is upstream — see TODO.
 */
function filterIndexLeakage(subjects: string[]): string[] {
  return subjects.filter(s => !isCommitSubject(s));
}

/**
 * How long a query waits for the local database to finish becoming ready
 * before asking the server instead.
 *
 * `waitForReady` waits for the WASM worker AND for the bootstrap seed, and the
 * seed is the whole bundled ontology: seventy-odd properties first, so later
 * resources parse with the right datatypes, then everything else. Measured on
 * a four-core box running four Playwright workers, that wait was 0.3 to 16s
 * routinely and **91 seconds** in the round that failed, with the worker
 * already initialized the whole time. An app's view asked its table for its
 * rows, the answer arrived 98 seconds later, and the page sat empty: the row
 * was on the server and in the local index all along.
 *
 * For hosted drives the wait is bounded and the server answers when it runs out, which is
 * what a client with no local database does anyway, and the server is
 * authoritative. Three seconds is what {@link Collection.fetchPage} already
 * gives the socket a few lines down.
 */
const LOCAL_DB_READY_GRACE_MS = 3000;

/**
 * How a {@link PropVal} compares the resource's value to the filter value.
 * `eq` (default) is equality / array membership; the rest are value-comparison
 * predicates. Mirrors the Rust `FilterOperator`.
 */
export type FilterOperator =
  | 'eq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'starts_with'
  | 'contains';

/** Compares two scalar values for the ordering operators — numeric when both
 * parse as numbers (ints, floats, timestamps), else lexical. */
function compareValues(actual: string, query: string): number {
  const a = Number(actual);
  const b = Number(query);

  if (!Number.isNaN(a) && !Number.isNaN(b)) {
    return a - b;
  }

  return actual < query ? -1 : actual > query ? 1 : 0;
}

/** Whether one scalar value satisfies the filter value + operator. */
function valueMatches(
  actual: string,
  query: string,
  operator: FilterOperator,
): boolean {
  switch (operator) {
    case 'gt':
      return compareValues(actual, query) > 0;
    case 'gte':
      return compareValues(actual, query) >= 0;
    case 'lt':
      return compareValues(actual, query) < 0;
    case 'lte':
      return compareValues(actual, query) <= 0;
    case 'starts_with':
      return actual.startsWith(query);
    case 'contains':
      return actual.includes(query);
    default:
      // `atomic:` and the legacy `did:ad:` name the same resource, and the
      // server answers `parent=` for both.
      return canonicalizeScheme(actual) === canonicalizeScheme(query);
  }
}

/**
 * Whether a resource's `property` satisfies the constraint, matching the
 * server's "value-in-property" semantics: single-valued props compare directly,
 * multi-valued props (arrays like `isA`) test per-element.
 */
function constraintMatches(
  resource: Resource,
  property: string,
  value: string,
  operator: FilterOperator = 'eq',
): boolean {
  // The server materializes `createdBy` for its index, but a client resource
  // carries the creator in its genesis certificate and has no such property.
  // Reading only the property made every member of a `createdBy` query read as
  // no longer matching the moment its resource was loaded, and the live update
  // stripped it from the list the server had just answered.
  const propVal =
    resource.get(property) ??
    (property === properties.createdBy ? resource.getCreatedBy() : undefined);

  if (Array.isArray(propVal)) {
    return propVal.some(v => valueMatches(`${v}`, value, operator));
  }

  return valueMatches(`${propVal}`, value, operator);
}

/** A single `(property, value)` constraint. Both are optional, mirroring the
 * server: property-only (resource has the prop), value-only (any prop holds
 * the value), or both. `operator` selects how value is compared (default
 * `eq`). */
export interface PropVal {
  property?: string;
  value?: string;
  operator?: FilterOperator;
}

export interface QueryFilter {
  property?: string;
  value?: string;
  /**
   * Extra constraints, combined with `property`/`value` using **AND**. Use
   * this to filter on more than one property (e.g. `isA = Commit` AND
   * `signer = <agent>`). The primary `property`/`value` above stay as
   * single-filter sugar.
   */
  filters?: PropVal[];
  sort_by?: string;
  sort_desc?: boolean;
  drive?: string;
  /**
   * Statistics to compute over **every** matching resource, not just the
   * current page. Computed by the store (server or local DB), so a total costs
   * one number rather than a fetch of every member.
   */
  aggregation?: Aggregation;
  /**
   * Constraints on values *computed* per resource — a duration, an amount, a
   * days-since — rather than stored on it. ANDed with `filters`.
   *
   * These can't use the query index (a running duration has no stable value to
   * key by), so the store evaluates them over the set the index narrows to. The
   * count and any aggregates describe the filtered set.
   */
  expression_filters?: ExpressionFilter[];
  /**
   * Also list members that sit in the Trash. Hidden by default, matching the
   * server. Sent to the server as `include_trashed=true` and to the local DB.
   */
  include_trashed?: boolean;
}

/** One constraint on a computed value: "logged more than an hour". */
export interface ExpressionFilter {
  expression: Expression;
  /** Numeric comparison, in the expression's own unit (milliseconds for a
   *  duration, days for a days-since). Defaults to `eq`. */
  operator?: 'eq' | 'gt' | 'gte' | 'lt' | 'lte';
  value: number;
  /** The instant to measure "now" against, for expressions that do. Send the
   *  same one for every filter in a query. */
  now_ms?: number;
  /** Minutes east of UTC the caller's days are in (`-new Date().getTimezoneOffset()`),
   *  so a DATE and "today" mean the caller's. */
  tz_offset_minutes?: number;
}

/** One statistic to compute. `count` needs no property. */
export interface Aggregate {
  /** Your own name for this statistic, echoed on the outcome. Needed to tell two
   *  statistics apart when neither names a property (two computed values). */
  id?: string;
  property?: string;
  /** A value computed per resource instead of read off it. Takes precedence over
   *  `property`. */
  expression?: Expression;
  function: AggregateFunction;
}

export type AggregateFunction = 'sum' | 'count' | 'avg' | 'min' | 'max';

/**
 * A value computed from a resource rather than stored on it: a duration, an
 * amount, a days-since, a next-due date. Evaluated by the store, so a total or a
 * filter can name one wherever it can name a property.
 *
 * A formula (parsed by the store's `evalexpr`) plus the property each identifier
 * in it reads: `{ formula: 'coalesce(until, now()) - start', vars: { start,
 * until } }`. Dates are milliseconds; a missing value makes the row's value
 * empty. Functions: `now()`, `coalesce(a, b, ..)`, `days(ms)`, `addDays(ms, n)`,
 * `daysUntilAnniversary(ms)`, and evalexpr's builtins.
 */
export interface Expression {
  kind: 'formula';
  formula: string;
  /** Identifier used in the formula → what it reads. */
  vars: Record<string, ExpressionBinding>;
}

/**
 * What a formula variable reads: a property of the row, a path of properties
 * read through references (`project.rate` is `{ path: [project, rate] }`), or
 * another formula over the same row (one computed column used by another).
 */
export type ExpressionBinding = string | { path: string[] } | Expression;

/** Break the statistics down per distinct value of a property. */
export interface AggregateGrouping {
  property: string;
  /** Date and timestamp properties are bucketed; `exact` gives one group per
   *  distinct value, which for a timestamp means one per row. */
  granularity?: 'exact' | 'day' | 'month';
  /** Minutes to add before bucketing, so days are the caller's days.
   *  `-new Date().getTimezoneOffset()`. */
  tz_offset_minutes?: number;
  /** Most buckets to return (the store defaults to 100). */
  limit?: number;
}

export interface Aggregation {
  aggregates: Aggregate[];
  group_by?: AggregateGrouping;
  /** The instant a computed value that measures against "now" (a running
   *  duration, a days-since) is evaluated at. Send `Date.now()` so the number
   *  agrees with the cells the client computed itself. */
  now_ms?: number;
  /** Minutes east of UTC the caller's days are in, as on `ExpressionFilter`. */
  tz_offset_minutes?: number;
}

/** One bucket of a breakdown. */
export interface AggregateGroup {
  /** A value's string form, an ISO day (`2026-07-30`) or month (`2026-07`).
   *  Empty for the resources that have no value for the grouping property. */
  key: string;
  value: number | null;
  count: number;
}

/** The answer to one requested statistic, over every matching resource. */
export interface AggregateOutcome {
  /** Echoes the request's `id`. */
  id?: string;
  property?: string;
  function: AggregateFunction;
  /** `null` when no resource had a usable value — not the same as `0`. */
  value: number | null;
  /** How many resources contributed a value. */
  count: number;
  groups?: AggregateGroup[];
  /** True when there were more buckets than the limit allowed. */
  groups_truncated?: boolean;
}

export interface CollectionParams extends QueryFilter {
  page_size: string;
  include_nested: boolean;
}

export interface CollectionOptions {
  noFetch?: boolean;
  endpoint?: string;
}

/**
 * A collection is a dynamic resource that queries the server for a list of resources that meet it's criteria.
 * Checkout [the docs](https://docs.atomicdata.dev/schema/collections.html) for more information.
 *
 * Keep in mind that the collection does currently not subscribe to changes in the store and will therefore not update if items are added or removed.
 * Use the `invalidate` method to force a refresh.
 */
export class Collection {
  public readonly __internalObject = this;
  private store: Store;
  private pages = new Map<number, Resource<Collections.Collection>>();
  /** Numbers the server reads in the order they start, and holds which one
   *  filled each page. Shared with clones, like `pages`. */
  private serverReads = { started: 0, filled: new Map<number, number>() };
  /** Where the time of each page load in flight went, for the client's
   *  timing telemetry (`collection.load` and its parts). */
  private loadTimings = new Map<number, LoadParts>();
  /**
   * subject → page index. Lets `applyResourceChange` answer "is this
   * subject already a member" in O(1) instead of scanning every loaded
   * page on every incoming `ResourceUpdated`. Maintained in lockstep
   * with `pages` via {@link setPage} / {@link clearPages}; the
   * applyResourceChange add/remove branches keep it consistent on
   * surgical mutations.
   */
  private _memberIndex = new Map<string, number>();
  /** Subjects that were added by `applyResourceChange`'s optimistic
   * path (matching newly-created resources whose server-side
   * `/query` index might lag). Preserved across `setPage` writes
   * from background fetches — without this, a stale server response
   * that says "0 members" silently wipes the optimistic add and the
   * UI loses the just-created resource until the next reload. */
  private _optimisticAdds = new Set<string>();
  /**
   * True when the store has destroyed `subject`.
   *
   * This used to be a `_removedSubjects` Set on each Collection, which meant
   * a Collection built after the delete — a second view on the same query, a
   * folder re-expanded — had no memory of it and admitted the subject from
   * the next stale answer. The store owns the fact now, so every Collection
   * on the same store agrees regardless of when it was built.
   */
  private isDestroyed(subject: string): boolean {
    return this.store.isDestroyed(subject);
  }

  /** Members that stopped matching while a refresh was in flight. Its answer
   *  can predate the change, and would list them again for good. */
  private _leftDuringRefresh = new Set<string>();

  /** Whether an answer that still lists `subject` is out of date. */
  private hasLeft(subject: string): boolean {
    return this.isDestroyed(subject) || this._leftDuringRefresh.has(subject);
  }
  private server: string;
  private params: CollectionParams;

  private _totalMembers = 0;
  /** The server stopped counting (`totalMembersIsLowerBound`). */
  private _totalMembersIsLowerBound = false;
  /** Full local query membership, including rows outside cached pages. */
  private _queriedMembers = new Set<string>();

  /** Statistics from the last loaded page. The store computes them over every
   *  matching resource, so any page carries the same numbers. */
  private _aggregates: AggregateOutcome[] = [];

  private _waitForReady: Promise<void>;
  /** One in-flight fetch per page. A virtualized list mounts several rows from
   * the same missing page in one render; without sharing this promise, every
   * row starts the same local query and the competing hydrations can leave the
   * page unresolved for all of their consumers. */
  private _pageFetches = new Map<number, Promise<void>>();
  private allMemberReaders = 0;
  /**
   * True while `fetchPage` is hydrating members into the store. Query
   * hydration fires `ResourceUpdated` for every row; `useCollection`
   * would otherwise optimistic-add them in arrival (unsorted) order
   * before `setPage` lands the sorted list — the table/sidebar flash
   * on open. Skip those adds; the in-flight fetch is about to write
   * the ordered page.
   */
  private _assemblingPage = false;
  /** The queries this collection waits for a server to answer. Rows that come
   *  along with one are hydration too, not new members. */
  private _serverQueries = new Set<string>();
  private static legacyQueryServers = new WeakMap<Store, Set<string>>();
  private legacyQuery = false;
  private readonly preferServer: boolean;
  private readonly throwOnError: boolean;
  private readonly trustedServer: boolean;
  private legacyMembers?: Promise<string[]>;

  public constructor(
    store: Store,
    server: string,
    params: CollectionParams,
    noFetch = false,
    options: {
      preferServer?: boolean;
      throwOnError?: boolean;
      trustedServer?: boolean;
    } = {},
  ) {
    this.store = store;
    this.server = server;
    this.params = params;
    this.preferServer = !!options.preferServer;
    this.throwOnError = !!options.throwOnError;
    this.trustedServer = !!options.trustedServer;

    if (!noFetch) {
      store.registerBulkRefreshable(this);
      // Route the initial fetch through `refresh()` rather than calling
      // `fetchPage(0)` directly. `refresh()` sets `_refreshInFlight`,
      // which `applyResourceChange` reads to know whether a late-
      // arriving matching subject (one whose `ResourceUpdated` event
      // fires while the initial WS `/query` GET is still blocked
      // behind auth) should set `_refreshPending` so the loop iterates
      // and re-queries the server. Without this, the matching subject
      // is silently dropped: the collection's pages stay empty and the
      // sidebar/table never reflects the just-created resource.
      // Reproducible under `ATOMIC_TEST_CPU_THROTTLE=5` via
      // `perf-sidebar-reload.spec.ts`.
      this._waitForReady = this.refresh();
      // Fetching starts at construction. A reader may await readiness later,
      // so handle the rejection now without replacing the rejected promise.
      if (this.throwOnError) void this._waitForReady.catch(() => undefined);
    }

    this.clearPages = this.clearPages.bind(this);
  }

  public get property(): string | undefined {
    return this.params.property;
  }

  public get value(): string | undefined {
    return this.params.value;
  }

  public get drive(): string | undefined {
    return this.params.drive;
  }

  public get filters(): PropVal[] {
    return this.params.filters ?? [];
  }

  public get sortBy(): string | undefined {
    return this.params.sort_by;
  }

  public get sortDesc(): boolean {
    return !!this.params.sort_desc;
  }

  public get pageSize(): number {
    return parseInt(this.params.page_size, 10);
  }

  /** Read at notification time, before deferring a membership update.
   * Query hydration is not a new row; the guard ends when assembly finishes. */
  public get isAssemblingPage(): boolean {
    const answered = this.store.queryBeingApplied;

    return (
      this._assemblingPage ||
      (answered !== undefined && this._serverQueries.has(answered))
    );
  }

  public get totalMembers(): number {
    return this._totalMembers;
  }

  /**
   * The server stopped counting this large collection: there are at least
   * `totalMembers` members. Show the count with {@link formatMemberCount}.
   * While it is set, `totalMembers` grows past the count as pages beyond it
   * load, so a list scrolls or pages on.
   */
  public get totalMembersIsLowerBound(): boolean {
    return this._totalMembersIsLowerBound;
  }

  public get totalPages(): number {
    return Math.ceil(this.totalMembers / this.pageSize);
  }

  /** The constraints on computed values this collection was built with. */
  public get expressionFilters(): ExpressionFilter[] {
    return this.params.expression_filters ?? [];
  }

  /** The aggregation this collection was built with, if any. */
  public get aggregation(): Aggregation | undefined {
    return this.params.aggregation;
  }

  /**
   * The statistics this collection asked for, over every matching resource.
   * Empty until a page has loaded (or when none were requested). They do not
   * change as you page: the store computed them over the whole filtered set.
   */
  public get aggregates(): AggregateOutcome[] {
    return this._aggregates;
  }

  public waitForReady(): Promise<void> {
    return this._waitForReady;
  }

  /**
   * Whether the first page can be read without waiting. Also true while a
   * refresh is pending, once a change made the collection show the members it
   * had. {@link waitForReady} waits for the refresh itself.
   */
  public get isFirstPageLoaded(): boolean {
    return this.pages.has(0);
  }

  private _refreshListeners = new Set<() => void>();

  /**
   * Calls `listener` after every `refresh()` that lands, whoever asked for it:
   * a view, the store after a bulk sync, or the collection itself. Members that
   * arrive that way are announced nowhere else. Returns the unsubscribe
   * function; call it, because a remembered collection outlives its view.
   */
  public onRefreshed(listener: () => void): () => void {
    this._refreshListeners.add(listener);

    return () => {
      this._refreshListeners.delete(listener);
    };
  }

  /**
   * Take over the list of an earlier collection for the same query, to build on
   * when a change arrives before this one has its first answer. Copies the
   * members, so `previous` is not affected.
   */
  public startFrom(previous: Collection): void {
    if (this.pages.has(0)) return;

    this._staleMembers =
      previous.pages.get(0)?.getSubjects(collections.properties.members) ??
      previous._staleMembers;
    this._staleTotal = previous._totalMembers;
  }

  public async getMemberWithIndex(index: number): Promise<string | undefined> {
    if (index >= this.totalMembers) {
      throw new Error('Index out of bounds');
    }

    const page = Math.floor(index / this.pageSize);

    if (!this.pages.has(page)) {
      const fetch = this.fetchPage(page);
      this._waitForReady = fetch;
      await fetch;
    }

    // `fetchPage` short-circuits without populating `pages` when there's
    // nothing to filter by or when local + server fetches both fail. Don't
    // crash the consumer — return undefined so iterators just skip the slot.
    const resource = this.pages.get(page);
    if (!resource) return undefined;

    const members = filterIndexLeakage(
      resource.getSubjects(collections.properties.members),
    );

    return members[index % this.pageSize];
  }

  public clearPages(): void {
    this._pageFetches.clear();
    this.pages = new Map();
    this.legacyMembers = undefined;
    this._memberIndex.clear();
    this._queriedMembers.clear();
    // Note: `_optimisticAdds` is preserved on `clearPages` — they
    // represent subjects we trust are members (locally-created and
    // confirmed at the resource layer); the next `setPage` merges
    // them into whatever the fetch returned.
  }

  /** Write `members` + `totalMembers` propvals onto a page Resource. */
  private writePageMembers(
    page: Resource<Collections.Collection>,
    members: string[],
    total: number,
  ): void {
    page.applyHydratedValues([
      [collections.properties.members, members],
      [collections.properties.totalMembers, total],
    ]);
  }

  /** Stamp an empty page so callers see `pages.has(page) === true`
   * + `totalMembers === 0` as the authoritative "no children" state. */
  private setEmptyPage(page: number): void {
    const empty = new Resource<Collections.Collection>(this.buildSubject(page));
    this.writePageMembers(empty, [], 0);
    this.setPage(page, empty);
    // `setPage` may have kept members that were added a moment ago.
    this._totalMembers = empty.props.totalMembers ?? 0;
  }

  /**
   * Single point that mutates `pages` so the member-subject index stays
   * in sync. Replaces any existing mapping for the same page index.
   *
   * Preserves `_optimisticAdds` subjects across the swap. A background
   * fetch (server `/query` or OPFS) can race a just-completed
   * optimistic add: if the server's `parent=` index hasn't caught up
   * with the just-pushed commit, it returns a member list that
   * doesn't include the new resource. Without this merge,
   * `setPage(0, server_empty)` clobbers the optimistic state and the
   * UI loses the resource. With it, the resource sticks until the
   * next iteration sees it server-side (or the user reloads).
   */
  private setPage(
    pageIdx: number,
    resource: Resource<Collections.Collection>,
  ): void {
    const incomingMembers = resource.getSubjects(
      collections.properties.members,
    );
    const retained = incomingMembers.filter(s => !this.hasLeft(s));

    if (retained.length !== incomingMembers.length) {
      const total = resource.get(collections.properties.totalMembers);
      this.writePageMembers(
        resource,
        retained,
        Math.max(
          0,
          (typeof total === 'number' ? total : incomingMembers.length) -
            (incomingMembers.length - retained.length),
        ),
      );
    }

    // Drop the old page's members from the index first, then re-add the
    // new page's. Members can move between pages on `refresh`, so we
    // can't just additively merge.
    const existing = this.pages.get(pageIdx);

    if (existing) {
      for (const s of existing.getSubjects(collections.properties.members)) {
        if (this._memberIndex.get(s) === pageIdx) {
          this._memberIndex.delete(s);
        }
      }
    }

    if (this._optimisticAdds.size > 0 && pageIdx === 0) {
      const incoming = resource.getSubjects(collections.properties.members);
      const incomingSet = new Set(incoming);
      const toAppend: string[] = [];

      for (const s of this._optimisticAdds) {
        if (!incomingSet.has(s)) toAppend.push(s);
      }

      if (toAppend.length > 0) {
        const merged = [...incoming, ...toAppend];
        const totalProp = resource.get(collections.properties.totalMembers);
        const baseTotal =
          typeof totalProp === 'number' ? totalProp : incoming.length;
        const newTotal = baseTotal + toAppend.length;
        this.writePageMembers(resource, merged, newTotal);
        // The merged total is the source of truth — caller (fetch
        // paths) will write `this._totalMembers = resource.props.totalMembers`
        // after setPage; ensure they read the post-merge value.
      }
    }

    this.pages.set(pageIdx, resource);

    for (const s of resource.getSubjects(collections.properties.members)) {
      this._memberIndex.set(s, pageIdx);
    }
  }

  /** Tracks an in-flight `refresh()` so concurrent callers reuse the same
   * promise instead of each kicking their own query. */
  private _refreshInFlight: Promise<void> | undefined;

  /** Set when `applyResourceChange` sees a new matching subject while a
   * refresh is already in flight. The active loop checks this after
   * `fetchPage` resolves and re-fetches if true — so the returned promise
   * resolves only AFTER the final state lands. Without this, a fast burst
   * of new matching resources (e.g. rapid row entry into a sorted table)
   * loses late arrivals: the in-flight `queryLocalDb` was queued before
   * they hit OPFS, no follow-up runs, and the cache stays stale until the
   * user reloads. */
  private _refreshPending = false;

  /** The first page and the count as they stood when the current `refresh()`
   * cleared them. A change that arrives before the fetch lands is placed on
   * top of these, so the collection never reads as only the changed row. */
  private _staleMembers: string[] = [];
  private _staleTotal = 0;
  /** The page 0 that {@link placeStandIn} wrote, until an answer replaces it. */
  private _standIn?: Resource<Collections.Collection>;

  /**
   * Put the members from before the current refresh back on page 0, so a change
   * that arrives before the answer is applied to the whole list. The refresh
   * cleared the member index, so without this every member looks new, and the
   * changed one stood in for the whole collection: a table remapped its rows
   * onto it, and typing into a row inserted moments before ended up in the rows
   * below. Without a refresh, or on a first load, the list starts empty.
   *
   * `changed` keeps its place even when it was just deleted, so the caller can
   * take it out and say so.
   */
  private placeStandIn(changed: string): void {
    const before = this._refreshInFlight ? this._staleMembers : [];
    const total = this._refreshInFlight ? this._staleTotal : 0;
    const members = before.filter(s => s === changed || !this.hasLeft(s));
    const page = new Resource<Collections.Collection>(this.buildSubject(0));

    this._totalMembers = total - (before.length - members.length);
    this.writePageMembers(page, members, this._totalMembers);
    // Not `setPage`: the list and its count already include optimistic adds.
    this.pages.set(0, page);
    this._standIn = page;
    for (const s of members) this._memberIndex.set(s, 0);
  }

  public async refresh(): Promise<void> {
    if (this._refreshInFlight) {
      this._refreshPending = true;

      return this._refreshInFlight;
    }

    this._refreshInFlight = (async () => {
      while (true) {
        this._refreshPending = false;
        this._staleMembers =
          this.pages.get(0)?.getSubjects(collections.properties.members) ?? [];
        this._staleTotal = this._totalMembers;
        this.clearPages();
        this._waitForReady = this.fetchPage(0);
        await this._waitForReady;
        if (!this._refreshPending) break;
      }
    })()
      .finally(() => {
        this._refreshInFlight = undefined;
        this._leftDuringRefresh.clear();
      })
      .then(() => {
        for (const listener of [...this._refreshListeners]) listener();
      });

    return this._refreshInFlight;
  }

  /**
   * Decide whether a single-resource change is relevant to this collection's
   * filter. Returns one of:
   *   - `'unchanged'` — not a member, not affected, do nothing
   *   - `'member-removed'` — resource was a member and isn't anymore; we
   *     surgically strip it from the cached page (cheap, no network)
   *   - `'member-added'` — resource is new and matches the filter; we
   *     surgically append it to the last loaded page. The server already
   *     confirmed the resource exists (we got the actual resource object
   *     here, delivered as a drive-wide `UPDATE` push). Trusting that
   *     authority avoids the race where the server's `/query` index hasn't
   *     yet caught up with the just-applied commit — refresh would return
   *     stale state and the new row would never appear in the UI without
   *     a page reload.
   *   - `'membership-stale'` — a *possible* new member surfaced (e.g.
   *     locally-applied resource not yet pushed). The caller should
   *     `refresh()` so the server-authoritative count and ordering land.
   *     Used when we don't have a confirmed `resource` object.
   *
   * The storm reduction this is designed for is still real: only collections
   * whose filter matches the change ever invalidate. Unrelated collections
   * (sidebar children of *other* folders, ontology lists, etc.) ignore.
   *
   * Pass `resource: undefined` to signal a removal.
   */
  public applyResourceChange(
    subject: string,
    resource: Resource | undefined,
  ): 'unchanged' | 'member-removed' | 'member-added' | 'membership-stale' {
    const fp = this.params.property;
    const fv = this.params.value;

    // No filter, nothing to evaluate. Same short-circuit as `fetchPage`.
    if (!fp || !fv) return 'unchanged';

    // Commit subjects leak into `parent=` indexes on both server and client.
    // `filterIndexLeakage` strips them at iteration; mirror that here so we
    // don't even consider treating one as a member.
    if (isCommitSubject(subject)) return 'unchanged';

    // `_new:` is the placeholder subject the store assigns before async
    // signing renames the resource to its real DID. The placeholder is UI
    // scaffold (e.g. `TableNewRow` pre-populates parent so the empty editor
    // row renders) and must not affect membership.
    if (subject.startsWith('_new:')) return 'unchanged';

    // A resource that is still loading, or whose read failed, has no
    // properties yet: it says nothing about membership. A table answered by
    // the server lists rows the store has not loaded, and each row cell asks
    // for its row, which notifies it once while loading. Reading that empty
    // copy as "no longer matches" stripped every row of a page as it scrolled
    // in, and the loaded copy then came back appended to the last page. Rows
    // shuffled, the count flickered, and a refresh in between left one row.
    // Removals arrive as `ResourceRemoved` (`resource === undefined`).
    if (resource && (resource.loading || resource.error)) return 'unchanged';

    // `r.get(fp)` is a string for single-valued properties (e.g. `parent`)
    // and an array for multi-valued ones (e.g. `isA`). Match like
    // server-side `/query` does ("value-in-property").
    const matches =
      !!resource &&
      // A destroyed subject is never a member, whatever state arrives for it.
      // Answers and pushes that were produced before the destroy landed keep
      // carrying its full body, and each one used to read as a member that
      // matches the filter.
      !this.isDestroyed(subject) &&
      constraintMatches(resource, fp, fv) &&
      // Every extra AND constraint must also hold (multi-property filtering).
      (this.params.filters ?? []).every(
        f =>
          f.property === undefined ||
          f.value === undefined ||
          constraintMatches(resource, f.property, f.value, f.operator ?? 'eq'),
      );

    // The store recorded a tombstone before it notified, so there is nothing to
    // remember for a removal — only the optimistic add to retract.
    if (matches) this._leftDuringRefresh.delete(subject);
    else this._optimisticAdds.delete(subject);

    // The current refresh cleared the members. Put them back before judging a
    // change to one of them; otherwise it reads as an arrival, or as nothing.
    if (
      this._refreshInFlight &&
      !this.pages.has(0) &&
      !this._assemblingPage &&
      this._staleMembers.includes(subject)
    ) {
      this.placeStandIn(subject);
    }

    // O(1) lookup via the maintained subject→page index instead of
    // scanning every loaded page on every incoming event. The within-
    // page `indexOf` for the remove path stays — that's the array
    // splice position, which we don't track separately.
    const foundInPage = this._memberIndex.get(subject);
    const currentlyMember = foundInPage !== undefined;

    // Computed constraints are evaluated by the query engine. Matching the
    // stored parent/class alone must not admit a row that the computed filter
    // excluded (especially while cold-load notifications arrive after a query).
    if (
      this.params.expression_filters?.length &&
      (matches || currentlyMember)
    ) {
      if (this._assemblingPage || resource?.new) return 'unchanged';

      return 'membership-stale';
    }

    // Fast path for the overwhelming majority of events: a resource we
    // don't track had a property change that doesn't make it a member.
    // Bail before the more expensive add/remove logic below.
    if (!matches && !currentlyMember) {
      return this._queriedMembers.has(subject)
        ? 'membership-stale'
        : 'unchanged';
    }

    if (matches && !currentlyMember) {
      // A later page being hydrated (possibly by another collection) is not
      // a new member. The count already includes the complete query result.
      if (this._queriedMembers.has(subject)) return 'unchanged';
      // Local-only drafts (`newResource()` created a genesis but no commit
      // has been signed-and-applied yet) shouldn't count as members.
      // `resource.new === true` until `signChanges` runs. Each
      // `TableNewRow` mounts and creates a draft with `parent` set;
      // without this filter every placeholder would be admitted as a
      // phantom row, and reloading an empty table would show 20+ ghost
      // rows. Once the resource is signed (and eventually pushed), it
      // fires another `ResourceUpdated` with `new=false` and lands here.
      if (resource.new) return 'unchanged';

      // Hydrating a local-DB page notifies `ResourceUpdated` for every
      // member before `setPage` writes the sorted list. Optimistic-adding
      // those in arrival order is the table/sidebar flash on open. The
      // in-flight fetch is about to land the ordered page; skip the add.
      // Keep this *off* during `queryLocalDb()` itself so a resource the
      // user creates while the query is in flight still appears.
      if (this._assemblingPage) return 'unchanged';

      // No page loaded yet — either the constructor's initial
      // `fetchPage(0)` hasn't completed, or `refresh()`'s active loop
      // just called `clearPages()` and is mid-fetch. Bootstrap page 0 so
      // consumers see this resource immediately.
      //
      // Don't set `_refreshPending`: the refresh loop would call
      // `clearPages` and re-fetch, and under load the server's
      // `/query` index can lag the just-pushed commit by enough that
      // it returns an EMPTY page — which would clobber our optimistic
      // add and the resource would vanish from the UI even though
      // it's in the store. Trust the local data; the next user-
      // initiated refresh (page reload, sort change) will reconcile
      // against the server.
      if (!this.pages.has(0)) this.placeStandIn(subject);

      // Append to the last loaded page directly. This handles both
      // unsorted collections and the `createdAt`-sorted default (where
      // append IS correct order). Other sort keys (e.g. `name`) may
      // place the row at the wrong position until the next page reload
      // re-queries `fetchPageFromLocalDb` via the OPFS index.
      //
      // Why not refresh-via-OPFS for sorted collections? In principle
      // `Collection.refresh()` → `fetchPageFromLocalDb()` would
      // re-sort correctly, and OPFS already has the resource (its put
      // was queued in `addResource` before this event fired). The
      // chain mechanism in `refresh()` (`_refreshPending` loop) handles
      // bursts. In practice the loop didn't recover all rows during
      // fast-burst tests — debugging deferred. For now: trust direct
      // append for the common case; full re-sort on user reload.
      const lastPageIdx = Math.max(...this.pages.keys());
      const lastPage = this.pages.get(lastPageIdx)!;
      const members = lastPage.getSubjects(collections.properties.members);
      if (members.includes(subject)) return 'unchanged'; // paranoia
      this._optimisticAdds.add(subject);
      this._totalMembers += 1;
      this._memberIndex.set(subject, lastPageIdx);

      const sorted = this.withMemberInSortedPosition(
        members,
        subject,
        this.pages.size === 1,
      );
      this.writePageMembers(lastPage, sorted.members, this._totalMembers);

      // A row that arrives while the rows around it are still loading cannot be
      // compared with them, so it went to the end. That stuck: after a reload
      // the local database answered with the rows it had, a sync pushed the
      // newest one in behind them, and a table showed the row inserted between
      // two others below both for good. The optimistic add keeps the row on
      // screen; the refresh puts it in the order the local index gives. One
      // that is already running is not asked again, see above.
      return sorted.placed || this._refreshInFlight
        ? 'member-added'
        : 'membership-stale';
    }

    if (!matches && currentlyMember) {
      // Resource no longer matches (deleted, or its `parent` changed). Strip
      // from the cached page in place — cheap, no fetch, and the count is
      // straightforwardly N-1 since we know the subject was a member.
      const page = this.pages.get(foundInPage!)!;
      const members = page.getSubjects(collections.properties.members);
      const idx = members.indexOf(subject);

      if (idx === -1) {
        // Index drift — the subject was indexed but not present on the
        // page. Drop the stale index entry and treat as no-op rather
        // than corrupt state further.
        this._memberIndex.delete(subject);

        return 'unchanged';
      }

      const next = [...members];
      next.splice(idx, 1);
      this._totalMembers = Math.max(0, this._totalMembers - 1);
      this._memberIndex.delete(subject);
      // No longer in the query result either, or it could never come back.
      this._queriedMembers.delete(subject);
      if (resource && this._refreshInFlight)
        this._leftDuringRefresh.add(subject);
      this.writePageMembers(page, next, this._totalMembers);

      return 'member-removed';
    }

    return 'unchanged';
  }

  public clone() {
    const collection = new Collection(this.store, this.server, this.params);
    collection._totalMembers = this._totalMembers;
    collection._waitForReady = this._waitForReady;
    collection.pages = this.pages;
    collection.serverReads = this.serverReads;
    // Share the index too — both clones look at the same `pages` Map,
    // so they should observe the same membership.
    collection._memberIndex = this._memberIndex;
    collection._queriedMembers = this._queriedMembers;

    return collection;
  }

  public async *[Symbol.asyncIterator]() {
    await this.waitForReady();

    for (let i = 0; i < this.totalMembers; i++) {
      const member = await this.getMemberWithIndex(i);

      if (member === undefined) {
        continue;
      }

      yield member;
    }
  }

  public async getAllMembers(): Promise<string[]> {
    this.allMemberReaders++;

    try {
      await this.waitForReady();
      const members: string[] = [];
      if (!(this.pageSize > 0)) return members;

      for (let page = 0; page < this.totalPages; page++) {
        const batch = await this.getMembersOnPage(page);
        for (const subject of batch) members.push(subject);
      }

      return members;
    } finally {
      this.allMemberReaders--;
    }
  }

  public async getMembersOnPage(page: number): Promise<string[]> {
    if (!this.pages.has(page)) {
      await this.fetchPage(page);
    }

    const resource = this.pages.get(page);

    if (!resource) {
      return [];
    }

    return filterIndexLeakage(
      (resource.props.members ?? []).filter(m => m !== undefined),
    );
  }

  /** The server in use is not the one that answers this query. */
  private get askedElsewhere(): boolean {
    return this.store.isForeignOriginSubject(this.server);
  }

  private buildSubject(page: number): string {
    const url = new URL(`${this.server}/query`);

    for (const [key, value] of Object.entries(this.params)) {
      // `filters` and `aggregation` are structured — serialised as JSON
      // below, not via the scalar `set()` (which would stringify to
      // "[object Object]").
      if (
        key === 'filters' ||
        key === 'aggregation' ||
        key === 'expression_filters' ||
        key === 'include_trashed'
      ) {
        continue;
      }

      if (value !== undefined) {
        url.searchParams.set(key, value);
      }
    }

    // The rows of another server have to come along. Read one by one, a row
    // that is not loaded names no drive, so the server in use would be asked
    // for it, which answers "not found".
    if (this.askedElsewhere) url.searchParams.set('include_nested', 'true');

    // AND constraints beyond the primary property/value, as a JSON array the
    // server parses in `construct_collection_from_params`.
    if (this.params.filters && this.params.filters.length > 0) {
      url.searchParams.set('filters', JSON.stringify(this.params.filters));
    }

    // Statistics over the whole matching set, computed by the store.
    if (this.params.aggregation?.aggregates.length) {
      url.searchParams.set(
        'aggregation',
        JSON.stringify(this.params.aggregation),
      );
    }

    // Constraints the index can't answer, evaluated by the store per row.
    if (this.params.expression_filters?.length) {
      url.searchParams.set(
        'expression_filters',
        JSON.stringify(this.params.expression_filters),
      );
    }

    if (this.params.include_trashed) {
      url.searchParams.set('include_trashed', 'true');
    }

    url.searchParams.set('current_page', `${page}`);

    return url.toString();
  }

  /**
   * {@link fetchPageUntimed}, timed: the whole load counts as
   * `collection.load`, with how much of it went to the server, the local
   * database and its worker's queue.
   */
  private fetchPage(page: number): Promise<void> {
    const pending = this._pageFetches.get(page);
    if (pending) return pending;

    const request = this.loadPage(page).finally(() => {
      if (this._pageFetches.get(page) === request)
        this._pageFetches.delete(page);
    });
    this._pageFetches.set(page, request);

    return request;
  }

  private async loadPage(page: number): Promise<void> {
    if (!this.params.property || !this.params.value) {
      return this.fetchPageUntimed(page);
    }

    const clock = pageClock();
    const parts = { server: 0, local: 0, queue: 0 };
    // A second load of the same page while one runs keeps its own tally.
    const outer = this.loadTimings.get(page);
    this.loadTimings.set(page, parts);

    try {
      await this.fetchPageUntimed(page);
    } finally {
      if (outer) this.loadTimings.set(page, outer);
      else if (this.loadTimings.get(page) === parts)
        this.loadTimings.delete(page);
      const { ms, ...onPage } = sincePageClock(clock);
      recordClientOp('collection.load', ms, { ...parts, ...onPage });
    }
  }

  /** Adds `ms` of `part` to the tally of the page load in flight. */
  private addLoadTime(page: number, part: keyof LoadParts, ms: number): void {
    const parts = this.loadTimings.get(page);

    if (parts) parts[part] += ms;
  }

  // The builder can run before a drive is selected. Use the same fallback
  // for routing and the local index, except on a foreign parent's origin.
  private get queryDrive(): string | undefined {
    return (
      this.params.drive ??
      (this.askedElsewhere ? undefined : this.store.getDrive())
    );
  }

  // A local drive or one bound to a different server can only use its
  // local index here. An explicit remote authority can answer directly.
  private get localOnly(): boolean {
    const { store, queryDrive: drive } = this;
    const { property, value } = this.params;
    const parent = property === core.properties.parent && value;
    if (parent && store.isUnhostedSubject(parent)) return true;
    if (!drive) return false;

    return this.trustedServer || this.askedElsewhere
      ? store.routeOf(drive).at === 'local'
      : store.readsLocally(drive) || !store.isLiveSyncedDrive(drive);
  }

  private async fetchPageUntimed(page: number): Promise<void> {
    // No-op when there's nothing to filter by. Without this, callers who
    // pass an undefined `value` (e.g. `useChildren(undefined)` for tables
    // and chatrooms that render children in their own UI) would fall
    // through to a server fetch that returns *every* resource with the
    // given property — wasted bandwidth and a real source of WS-storm
    // refetches triggered by drive-wide UPDATE pushes.
    if (!this.params.property || !this.params.value) {
      return;
    }

    if (this.localOnly) {
      if ((await this.fetchPageFromLocalDb(page)) === 'no-db') {
        this.setEmptyPage(page);
      }

      return;
    }

    // A foreign HTTP authority has not replicated its complete index into
    // this client's OPFS. Neither an empty nor a partially cached local set
    // answers its query, and its HTTP availability is independent of our
    // home server's WebSocket handshake.
    if (this.trustedServer) {
      await this.fetchPageFromServer(page, { noWebSocket: true });

      return;
    }

    if (this.askedElsewhere) {
      await this.fetchPageFromServer(page);

      return;
    }

    // On a first visit the local database is new: it has nothing to answer
    // with, so do not wait for it to open. A returning visitor keeps the
    // local-first path below.
    const serverFirst = this.serverAnswersFirst();

    // On desktop, and on a first visit, the drive's node can answer a signed
    // HTTP query while the new socket is still authenticating. Nested pages
    // also need HTTP once connected: a socket GET carries only the query's own
    // snapshot, without the referenced children. Keep the socket fallback on
    // failure.
    if (
      (serverFirst ||
        (this.store.requireOnlineWrites &&
          (!this.store.serverConnected || this.params.include_nested) &&
          !this.store.getClientDb())) &&
      this.params.property === core.properties.parent &&
      this.params.drive &&
      canonicalizeScheme(this.params.drive) ===
        canonicalizeScheme(this.params.value)
    ) {
      try {
        await this.store.withinServerFirstDeadline(
          this.buildSubject(page),
          this.fetchPageFromServer(page, { noWebSocket: true }),
        );

        return;
      } catch {
        // The socket may still come up.
      } finally {
        this.store.settleRootList();
      }
    } else if (serverFirst) {
      try {
        await this.store.withinServerFirstDeadline(
          this.buildSubject(page),
          this.fetchPageFromServer(page),
        );

        return;
      } catch {
        // Fall through to the local database.
      }
    }

    // A list that grows large is cheaper for the server to sort and page than
    // for this client to build every member of. Wait briefly for the
    // connection; without one the local database answers as usual.
    if (
      this.preferServer &&
      (this.store.serverConnected ||
        (await this.store.waitForServerConnected(3000)))
    ) {
      try {
        await this.fetchPageFromServer(page);

        return;
      } catch {
        // Fall through to the local database.
      }
    }

    // OPFS-first: try the local WASM DB before reaching for the
    // network. After the initial drive-sync, the WASM DB is the
    // source of truth for `parent=` queries — an authoritative empty
    // result lands as `'ok'`. We only fall through to a server
    // `/query` when OPFS is absent, not ready, or doesn't have the
    // data yet (returns `'no-db'`).
    //
    // History: an earlier revision raced server vs OPFS to win the
    // race on cold loads. That was paid for by every populated drive
    // firing a redundant `/query` for every `useChildren` /
    // `useCollection` mount on every page load — visible in the
    // user's WS log as 30+ duplicate frames after refresh. Reversed
    // here. The cold-load case pays at most one extra OPFS wait
    // before the server fetch fires.
    const answered = (await this.fetchPageFromLocalDb(page)) === 'ok';

    // It turned out to be new while this query waited for it.
    if (!answered && !serverFirst && this.serverAnswersFirst()) {
      return this.fetchPageUntimed(page);
    }

    if (answered) {
      // Only a drive synced into this client has its whole membership here.
      // Anything else holds what this client happened to fetch or create: a
      // guest in a chatroom shared from someone else's drive had their own
      // messages and the ones present when they joined, and trusting that
      // hid every later message from the host, on every reload. Asked once
      // per page per session, not on every mount.
      //
      // An empty page in a synced drive is trusted too. A drive migrated from
      // a pre-local-first server once synced without its rows (no Loro
      // snapshots, and only URL-nested subjects for HTTP drives), which left
      // tables without rows; the server now backfills those snapshots and
      // walks `parent`, so sync brings them. Asking the server about every
      // empty page instead cost a `/query` per table row for its comments.
      //
      // An unhosted drive is never asked about: its server answer is empty,
      // and used to replace the totals this device had worked out.
      if (
        this.store.serverConnected &&
        !this.localOnly &&
        !this.store.hasCompletedDriveSyncFor(this.queryDrive) &&
        !this.store.collectionPagesAnsweredByServer.has(this.buildSubject(page))
      ) {
        await this.completeFromServer(page);
      }

      return;
    }

    // The drive may have been disconnected during the read.
    if (this.localOnly) {
      this.setEmptyPage(page);

      return;
    }

    // The local DB couldn't answer and the socket isn't up yet — the cold-load
    // window. This wait used to be reserved for stores with no OPFS at all,
    // which left the far more common case (OPFS present, index not populated
    // for this parent) falling off the end of this method: no fetch, no retry,
    // and `_waitForReady` resolving anyway, so the UI rendered "no members"
    // with neither a loader nor an error and nothing ever asked again. A
    // signed-in session loses this race by design — `serverConnected` only
    // flips after AUTH_OK — which is why the sidebar came up empty when signed
    // in and full when signed out. Being offline for real costs one bounded
    // wait, and the page still ends up empty, which is the truth then.
    if (!this.store.serverConnected) {
      await this.store.waitForServerConnected(3000);
    }

    // Without a socket, a first visit waits for the request that still runs.
    // Ending here would show an empty list, and its answer would not be drawn.
    if (this.store.serverConnected || serverFirst) {
      await this.fetchPageFromServer(page).catch(error => {
        if (this.throwOnError) throw error;
      });
      this.retryAfterDriveSync();
    }
  }

  /** {@link Store.serverAnswersFirst} for this query. Not when the server in
   *  use does not have the drive, nor while a write to the drive waits to be
   *  sent: its list would lack it. */
  private serverAnswersFirst(): boolean {
    const drive = this.queryDrive;

    return (
      !this.localOnly &&
      this.store.serverAnswersFirst(this.params.value!, drive) &&
      !this.store.outbox
        .pending()
        .some(
          ({ subject }) =>
            !drive ||
            !this.store.resources.has(subject) ||
            canonicalizeScheme(this.store.driveOfSubject(subject)) ===
              canonicalizeScheme(drive),
        )
    );
  }

  /**
   * A member's sort key, read from the store. `sortOrder` (fractional
   * sibling-order key) falls back to the creation time, mirroring the server's
   * query index, so explicitly positioned resources interleave with untouched
   * ones. Client resources usually lack a materialized `createdAt` propval, so
   * the genesis Loro change is read directly.
   */
  private sortKeyOf(subject: string, sortBy: string): unknown {
    const isSortOrder = sortBy === dataBrowser.properties.sortOrder;
    const isCreatedAt = sortBy === commits.properties.createdAt;
    const resource = this.store.resources.get(subject);
    let key = resource?.get(sortBy);

    if (typeof key === 'number' && (isSortOrder || isCreatedAt)) {
      key = isCreatedAt ? normalizeLoroChangeTimestampMs(key) : key;
    } else if (key === undefined && resource && (isSortOrder || isCreatedAt)) {
      key = resource.getCreatedAt();
    }

    return key;
  }

  /**
   * `members` with `subject` added: in its sorted place when the collection is
   * sorted on a key the store can read and the page holds the whole list,
   * else at the end. A local database that has only some of the members at
   * load (the rest arrive a moment later) would otherwise list them in the
   * order they arrive, so a row that belongs between two others ends up first.
   *
   * `placed` is false when the position is a guess: the new member has a key,
   * but a member it had to be compared with is not in the store yet, so it was
   * put at the end without being compared. The caller must have the order
   * re-read from the local database, which sorts by its own index.
   */
  private withMemberInSortedPosition(
    members: string[],
    subject: string,
    wholeList: boolean,
  ): { members: string[]; placed: boolean } {
    const sortBy = this.params.sort_by;

    if (!sortBy || !wholeList)
      return { members: [...members, subject], placed: true };

    const sortDesc = !!this.params.sort_desc;
    const key = this.sortKeyOf(subject, sortBy);

    // A member the store does not hold yet has no key to compare against.
    if (key === undefined)
      return { members: [...members, subject], placed: true };

    // Walk back from the end only as far as the new member sorts before the
    // one it is compared with. A late arrival usually belongs at the end, so
    // this reads one key, not the whole list: reading every key per added
    // member made loading a large collection quadratic.
    let at = members.length;

    while (at > 0) {
      const prev = this.sortKeyOf(members[at - 1]!, sortBy);

      if (prev === undefined) {
        return { members: [...members, subject], placed: false };
      }

      if (
        compareSortKeys(prev, key, members[at - 1]!, subject, sortDesc) <= 0
      ) {
        break;
      }

      at -= 1;
    }

    return {
      members: [...members.slice(0, at), subject, ...members.slice(at)],
      placed: true,
    };
  }

  /**
   * Replace a page the local DB answered with the server's, keeping any member
   * only the local DB knows: a write the server hasn't acknowledged yet must
   * not vanish because the server answered first. When the server can't be
   * reached, the local page stands.
   */
  private async completeFromServer(page: number): Promise<void> {
    const local = this.pages.get(page)?.props.members ?? [];

    try {
      await this.fetchPageFromServer(page);
    } catch {
      return;
    }

    this.store.collectionPagesAnsweredByServer.add(this.buildSubject(page));

    const fetched = this.pages.get(page);

    if (!fetched) return;

    const members = fetched.props.members ?? [];
    const localOnly = local.filter(s => !members.includes(s));

    if (localOnly.length === 0) return;

    const total = (this._totalMembers ?? members.length) + localOnly.length;
    this.writePageMembers(fetched, [...members, ...localOnly], total);
    this.setPage(page, fetched);
    this._totalMembers = total;
  }

  /**
   * Resolve a page from the local WASM DB. Returns:
   *   - `'ok'` — query ran and the page is populated (possibly with zero
   *     members, which is a legitimate empty result for this filter).
   *   - `'no-db'` — local DB can't answer (no clientDb, query failed, or an
   *     indexed query with no drive scope to run it under). Caller may fall
   *     back to a server `/query`.
   *
   * After the first drive-sync the WASM index is the source of truth for
   * `parent=…` queries; an empty result means "this parent really has no
   * children", not "I haven't loaded yet". Falling back to a server
   * `/query` in that case just produces redundant traffic — sync already
   * delivered everything the server has.
   */
  private async fetchPageFromLocalDb(page: number): Promise<'ok' | 'no-db'> {
    const start = nowMs();

    try {
      return await this.fetchPageFromLocalDbUntimed(page);
    } finally {
      const ms = nowMs() - start;
      this.addLoadTime(page, 'local', ms);
      recordClientOp('collection.local', ms);
    }
  }

  private async waitForLocalIndex(ready: Promise<boolean>): Promise<void> {
    if (
      !this.localOnly &&
      (await withDeadline(ready, LOCAL_DB_READY_GRACE_MS, false))
    )
      return;

    // Recheck after the grace period. A disconnected drive always needs
    // its local index, even with a working socket for other drives.
    if (this.localOnly) {
      await ready;

      return;
    }

    if (this.store.serverConnected) return;

    // Offline at the deadline. Use whichever source becomes ready first.
    let off: (() => void) | undefined;

    try {
      await Promise.race([
        ready,
        new Promise<void>(resolve => {
          off = this.store.onceServerConnected(resolve);
        }),
      ]);
    } finally {
      off?.();
    }
  }

  private async fetchPageFromLocalDbUntimed(
    page: number,
  ): Promise<'ok' | 'no-db'> {
    // Both property and value are required for a meaningful local query.
    if (!this.params.property || !this.params.value) {
      return 'no-db';
    }

    // On cold start the worker may still be attaching after agent-key initialization.
    if (
      !(await this.store.unlessServerFirst(this.store.waitForClientDb(), () =>
        this.serverAnswersFirst(),
      ))
    )
      return 'no-db';

    const clientDb = this.store.getClientDb();
    if (!clientDb) return 'no-db';

    if (!clientDb.isReady) {
      await this.store.unlessServerFirst(
        this.waitForLocalIndex(clientDb.waitForReady()),
        () => this.serverAnswersFirst(),
      );
      // Not ready in time, or new: `fetchPage` asks the server.
      if (!clientDb.isReady) return 'no-db';
    }

    // Query without sort: we fetch all matching subjects with their JSON-AD
    // payloads, hydrate them into the store, and sort client-side. Hydrating
    // up front matters:
    // immediately after a page reload `store.resources` is empty, so without
    // it the sort key lookup returns `undefined` for every member and the
    // sort silently degrades to the index's natural order.
    const hasExtraFilters =
      !!this.params.filters && this.params.filters.length > 0;

    const drive = this.queryDrive;

    // Extra AND constraints route through the indexed path
    // (`query_complex`), which REQUIRES a drive scope: the query index is
    // keyed by drive. Without one the worker can only answer with
    // "Indexed queries require a drive scope", so don't ask — fall back to
    // the server `/query` instead of burning a worker round-trip on a
    // guaranteed error.
    if (hasExtraFilters && !drive) {
      return 'no-db';
    }

    // While a drive sync is still pulling data, the local database may hold
    // only part of the members (a chat of thousands of messages, say). The
    // server has them all, so let it answer instead of a partial list, and do
    // not queue a query behind the sync's writes first.
    const needsServer = () =>
      this.store.serverConnected &&
      this.store.isDriveSyncPulling(drive) &&
      !this.localOnly &&
      !this.store.hasCompletedDriveSyncFor(drive);
    if (needsServer()) return 'no-db';

    // Whether this drive's sync had finished when the question was asked, not
    // when the answer came back. A query posted while the sync was still
    // landing can be answered after it finished, and its empty result predates
    // the rows the sync wrote: believing that one hid the whole table.
    const syncedWhenAsked =
      this.localOnly || this.store.hasCompletedDriveSyncFor(drive);

    const query = this.store.queryLocalDb({
      property: this.params.property,
      value: this.params.value,
      filters: this.params.filters,
      // Always scoped. Without `filters` (and without `sort_by`) the WASM DB
      // answers from its basic prop/val index, which checks each row's
      // `drive` stamp against a DID drive. Leaving the drive out listed every
      // synced drive's matches (#2944: apps installed in one drive showed as
      // installed in all of them).
      drive,
      includeResources: true,
      // Aggregated in WASM over the whole matching set, exactly as the server
      // would — the local DB is not a lesser source here.
      expressionFilters: this.params.expression_filters?.length
        ? this.params.expression_filters
        : undefined,
      aggregation: this.params.aggregation?.aggregates.length
        ? this.params.aggregation
        : undefined,
      includeTrashed: this.params.include_trashed ? true : undefined,
    });

    // With a server to ask, a local query that has not answered by the read
    // deadline (a worker busy with a drive sync's writes) is no answer. An
    // unhosted parent has no server to ask, so it waits as long as it takes.
    const result =
      this.store.serverConnected && !this.localOnly
        ? await withDeadline(query, this.store.localReadDeadlineMs(), null)
        : await query;

    // The worker says how long the query waited behind other work.
    if (result?.timing) this.addLoadTime(page, 'queue', result.timing.queueMs);

    // Worker returned no result (query error / DB not available). Don't
    // overwrite the page — `fetchPage` races us against `/query`, and a
    // late `setEmptyPage` here can clobber a server result that already
    // landed. Just signal "no-db" so callers fall back.
    if (!result) {
      return 'no-db';
    }

    // The sync may have started pulling while the query ran.
    if (needsServer()) return 'no-db';

    // Hydrate + sort + setPage must not optimistic-add via ResourceUpdated.
    // Set the flag only around this slice — not the `queryLocalDb` wait
    // above — so a locally created member during the query still lands.
    this._assemblingPage = true;

    try {
      return this.finishLocalDbPage(page, result, drive, syncedWhenAsked);
    } finally {
      this._assemblingPage = false;
    }
  }

  /** Hydrate query payloads, sort, and write the page. Caller holds
   *  `_assemblingPage`. */
  private finishLocalDbPage(
    page: number,
    result: {
      subjects: string[];
      resources?: string[];
      count: number;
      aggregates?: AggregateOutcome[];
    },
    drive: string | undefined,
    syncedWhenAsked: boolean,
  ): 'ok' | 'no-db' {
    if (result.count === 0) {
      this._queriedMembers.clear();

      // Empty local result is normally authoritative — but it's ambiguous
      // until THIS drive has been synced (the index may be mid-populate, or
      // never populated at all). Once its sync has completed we trust the
      // empty: a freshly-created table or folder just has no children.
      // Otherwise fall back to `/query`.
      //
      // Per-drive on purpose. Asking whether *any* sync had finished meant a
      // synced personal drive vouched for every other drive too, so browsing
      // a drive that was never synced locally showed nothing at all.
      //
      // An unhosted parent never syncs: this device is all there is to ask.
      if (syncedWhenAsked || this.localOnly) {
        // `fetchPage` races us against `/query`. If the server already
        // populated the page with non-empty data, leave it — server is
        // authoritative for the instant of the query. A stand-in is not an
        // answer: only the members added to it survive.
        if (!this.pages.has(page) || this.pages.get(page) === this._standIn) {
          this.setEmptyPage(page);
        }

        // An empty matching set still has statistics (count = 0, sum = null).
        // Dropping them left dashboard/table totals as an em-dash: the UI
        // treated "no outcomes" as "not yet computed" and nothing re-asked,
        // because the resources were already in the JS store.
        this._aggregates = result.aggregates ?? [];

        return 'ok';
      }

      return 'no-db';
    }

    // A big collection is sorted from the sort key read out of each member's
    // JSON, and only the members on the requested page are built into
    // resources. Building all of them (a chat of thousands of messages) took
    // tens of seconds to show the first fifty.
    let jsonBySubject: Map<string, string> | undefined;
    let jsonSortKeys: Map<string, unknown> | undefined;

    if (
      result.resources &&
      result.resources.length === result.subjects.length &&
      result.subjects.length > LAZY_HYDRATE_THRESHOLD &&
      this.params.sort_by
    ) {
      jsonBySubject = new Map(
        result.subjects.map((subject, i) => [subject, result.resources![i]!]),
      );
      jsonSortKeys = sortKeysFromJsonAd(this.params.sort_by, jsonBySubject);

      if (!jsonSortKeys) jsonBySubject = undefined;
    }

    if (
      !jsonBySubject &&
      result.resources &&
      result.resources.length === result.subjects.length
    ) {
      for (let i = 0; i < result.subjects.length; i++) {
        if (this.isDestroyed(result.subjects[i]!)) continue;
        this.store.hydrateResourceFromJsonAd(
          result.subjects[i]!,
          result.resources[i]!,
        );
      }
    }

    // Strip commit subjects from BOTH the subjects array AND the count.
    // Filtering only at iteration time (`getMemberWithIndex`) leaves the
    // inflated count in `collection.totalMembers`, so consumers like
    // `TableResource` and react-window render an empty `TableRow` slot
    // for the missing index that gets stuck on a loading shimmer. Stripping
    // here keeps the count and the addressable members consistent.
    result.subjects = filterIndexLeakage(result.subjects).filter(
      subject => !this.hasLeft(subject),
    );
    result.count = result.subjects.length;
    this._queriedMembers = new Set(result.subjects);
    // Row notifications can arrive during the query, even for later pages.
    for (const subject of this._queriedMembers)
      this._optimisticAdds.delete(subject);

    if (result.subjects.length === 0) {
      this.setEmptyPage(page);
      this._aggregates = result.aggregates ?? [];

      return 'ok';
    }

    // Client-side sorting — pre-fetch sort keys to avoid repeated Map lookups.
    const sortBy = this.params.sort_by;

    if (sortBy) {
      const sortDesc = !!this.params.sort_desc;
      const sortKeys = new Map<string, unknown>();
      // `sortOrder` (fractional sibling-order key) falls back to the creation
      // time — mirroring the server's query index — so explicitly positioned
      // resources interleave with untouched ones. Client resources usually
      // lack a materialized `createdAt` propval, so read the genesis Loro
      // change directly.

      for (const s of result.subjects) {
        if (jsonSortKeys) {
          sortKeys.set(s, jsonSortKeys.get(s));
          continue;
        }

        sortKeys.set(s, this.sortKeyOf(s, sortBy));
      }

      // Ordered to match the server, because the same collection can be
      // answered by either and the two must not disagree. A row list that
      // reshuffles depending on which side answered reads as data changing
      // under you.
      //
      //   - Missing values FIRST. The server encodes them as `TAG_NONE`
      //     (0x05), below every value tag, so they lead an ascending sort.
      //     This used to return 1 and push them last.
      //   - Ties broken by subject. The server's member key is
      //     `id || sort_key || subject`, so equal sort keys come back in
      //     subject order. Returning 0 here left them in whatever order the
      //     local index happened to yield — stable, but stable at a
      //     different order than the server's, which is exactly the case
      //     where every row shares a value (an unfilled column).
      result.subjects.sort((a, b) =>
        compareSortKeys(sortKeys.get(a), sortKeys.get(b), a, b, sortDesc),
      );
    }

    // A bulk reader will visit every page. The local worker has already
    // returned all rows, so slice the remaining pages from this one result.
    // Keep virtualized reads lazy and let unsynced drives consult the host
    // for each page, as usual.
    const pageSize = this.pageSize;
    const bulk =
      this.allMemberReaders > 0 &&
      pageSize > 0 &&
      (syncedWhenAsked || !this.store.serverConnected) &&
      this._optimisticAdds.size === 0;
    const end = bulk ? Math.ceil(result.count / pageSize) : page + 1;
    const resource = new Resource<Collections.Collection>(
      this.buildSubject(page),
    );

    for (let index = page; index < Math.max(end, page + 1); index++) {
      const offset = index * pageSize;
      const subjects = result.subjects.slice(offset, offset + pageSize);

      if (jsonBySubject) {
        for (const subject of subjects) {
          const json = jsonBySubject.get(subject);
          if (json) this.store.hydrateResourceFromJsonAd(subject, json);
        }
      }

      const target =
        index === page
          ? resource
          : new Resource<Collections.Collection>(this.buildSubject(index));
      this.writePageMembers(target, subjects, result.count);
      this.setPage(index, target);
    }

    // `setPage` may have merged optimistic adds (resources created locally
    // but not yet in the local-DB query result) into the page. Use the
    // post-merge total it wrote — `result.count` is the pre-merge count, and
    // setting it here would make consumers that iterate `0..totalMembers`
    // skip the just-added resource. `fetchPageFromServer` already does this.
    const mergedTotal = resource.props.totalMembers;
    this._totalMembers = isNumber(mergedTotal) ? mergedTotal : result.count;
    // Computed by the same Rust code the server runs, so an offline table shows
    // the same totals rather than none.
    this._aggregates = result.aggregates ?? [];

    return 'ok';
  }

  /** Old nodes have no drive or multi-filter query support. Fetch the base
   * match set, then apply scope, AND filters, sorting and pagination here. */
  private async fetchLegacyPage(page: number): Promise<void> {
    this.legacyMembers ??= this.loadLegacyMembers();
    const subjects = [...(await this.legacyMembers)];

    if (subjects.length === 0) {
      this.setEmptyPage(page);

      return;
    }

    this.finishLocalDbPage(
      page,
      { subjects, count: subjects.length },
      this.params.drive,
      this.store.hasCompletedDriveSyncFor(this.params.drive),
    );
  }

  private async loadLegacyMembers(): Promise<string[]> {
    if (this.params.aggregation || this.params.expression_filters?.length) {
      throw new Error(
        'This legacy server does not support query expressions or aggregation',
      );
    }

    const raw = new Collection(
      this.store,
      this.server,
      {
        ...this.params,
        drive: undefined,
        filters: undefined,
        sort_by: undefined,
        sort_desc: undefined,
        include_nested: true,
        page_size: '500',
      },
      true,
      { throwOnError: this.throwOnError },
    );
    await raw.fetchPageFromServer(0);
    const candidates = await raw.getAllMembers();
    const subjects: string[] = [];
    const drive = this.params.drive;

    const inDrive = async (subject: string): Promise<boolean> => {
      const seen = new Set<string>();
      let current: string | undefined = subject;

      while (current) {
        if (current === drive) return true;
        if (seen.has(current)) return false;
        seen.add(current);
        const ancestor = await this.store.getResource(current);
        if (ancestor.error) throw ancestor.error;
        current = ancestor.get(core.properties.parent) as string | undefined;
      }

      return false;
    };

    for (const subject of candidates) {
      // A direct parent query is already scoped when the parent is the drive.
      if (
        drive &&
        !(
          this.params.property === core.properties.parent &&
          this.params.value === drive
        ) &&
        !(await inDrive(subject))
      )
        continue;
      const filters = this.params.filters ?? [];

      if (filters.length || this.params.sort_by) {
        const resource = await this.store.getResource(subject);
        if (resource.error) throw resource.error;
        if (
          !filters.every(filter => {
            const entries = filter.property
              ? ([[filter.property, resource.get(filter.property)]] as const)
              : Object.entries(resource.getPropVals());

            return entries.some(([property, value]) =>
              filter.value === undefined
                ? value !== undefined
                : constraintMatches(
                    resource,
                    property,
                    filter.value,
                    filter.operator,
                  ),
            );
          })
        )
          continue;
      }

      subjects.push(subject);
    }

    return subjects;
  }

  /** Set while a query that neither the local database nor the server could
   *  answer waits for its drive's sync to finish. */
  private _syncRetry: (() => void) | undefined;
  private _syncRetried = false;

  /**
   * The local database did not answer yet and the server did not either. That
   * is no answer, and nothing asks again by itself: the table stays empty until
   * a reload. The sync that is still filling the local database is what makes
   * the next local answer believable, so ask once it has finished.
   */
  private retryAfterDriveSync(): void {
    if (this.pages.has(0) || this._syncRetry) return;

    const drive = this.queryDrive;

    if (!drive) return;

    const retry = () => {
      this._syncRetry = undefined;
      this.refresh().catch(() => undefined);
    };

    if (this.store.hasCompletedDriveSyncFor(drive)) {
      // Finished while this query was running, so the next local answer counts.
      // Once only: a client without a usable local database must not loop.
      if (this._syncRetried) return;

      this._syncRetried = true;
      retry();

      return;
    }

    this._syncRetry = this.store.onceDriveSynced(drive, retry);
  }

  private async fetchPageFromServer(
    page: number,
    options?: { noWebSocket: boolean },
  ): Promise<void> {
    const start = nowMs();

    try {
      // The drive can be disconnected while waiting for a socket or database.
      if (this.localOnly) return;

      return await this.fetchPageFromServerUntimed(page, options);
    } finally {
      const ms = nowMs() - start;
      this.addLoadTime(page, 'server', ms);
      recordClientOp('collection.server', ms);
    }
  }

  private async fetchPageFromServerUntimed(
    page: number,
    options?: { noWebSocket: boolean },
  ): Promise<void> {
    if (
      this.legacyQuery ||
      (/^https?:\/\//.test(this.params.drive ?? '') &&
        Collection.legacyQueryServers.get(this.store)?.has(this.server))
    )
      return this.fetchLegacyPage(page);
    const { serverReads } = this;
    const read = ++serverReads.started;
    const subject = this.buildSubject(page);
    this._serverQueries.add(subject);
    const resource = await this.store
      .fetchResourceFromServer<Collections.Collection>(
        subject,
        this.trustedServer
          ? {
              ...options,
              drive: this.params.drive,
              trustedServer: this.server,
            }
          : this.server !== this.store.getServerUrl()
            ? { ...options, drive: this.params.drive }
            : options,
      )
      .finally(() => this._serverQueries.delete(subject));

    if (!resource) {
      throw new Error('Invalid collection: resource does not exist');
    }

    if (resource.error) {
      // Negotiate only on the explicit unsupported-parameter response.
      if (
        new URL(subject).searchParams.has('drive') &&
        /^https?:\/\//.test(this.params.drive ?? '') &&
        resource.error.message.endsWith('Invalid query param: drive')
      ) {
        this.legacyQuery = true;
        const servers =
          Collection.legacyQueryServers.get(this.store) ?? new Set<string>();
        servers.add(this.server);
        Collection.legacyQueryServers.set(this.store, servers);

        return this.fetchPageFromServerUntimed(page);
      }

      if (this.throwOnError) throw resource.error;
      throw new Error(
        `Invalid collection: resource has error: ${resource.error}`,
      );
    }

    // The `/query` response is a Loro snapshot. If it arrived before Loro WASM
    // finished loading it was BUFFERED (not materialized), so `members` /
    // `totalMembers` read as undefined — the collection lands empty and the
    // `total-members is not a number` throw below is swallowed by the caller's
    // `.catch`, leaving the sidebar/table blank with no error. This is the same
    // GET-before-Loro-ready race that affected the drive resource. Ensure Loro
    // is loaded and force-materialize the doc before reading its props.
    await enableLoro();
    resource.getLoroDoc();

    // Same leak as `fetchPageFromLocalDb`: the server's atom-by-atom index
    // can register a Commit's `subject` (a `did:ad:commit:` URI) under the
    // committed-resource's parent, so a `parent=<table>` query comes back
    // with phantom commit-id members that point at nothing useful for
    // table-row rendering. Strip them and recount so the synthetic
    // collection page exposes the right `totalMembers`.
    const rawMembers = (resource.props.members ?? []).filter(
      (m): m is string => m !== undefined,
    );
    const filteredMembers = filterIndexLeakage(rawMembers);
    const answeredTotal = resource.props.totalMembers;

    if (!isNumber(answeredTotal)) {
      throw new Error('Invalid collection: total-members is not a number');
    }

    // A read past its deadline goes on, and can answer after its replacement.
    if ((serverReads.filled.get(page) ?? 0) > read) return;
    serverReads.filled.set(page, read);
    this.readRowsLeftOut(filteredMembers);

    // The answer is the store's copy of the query resource, shared by every
    // collection that asks the same question. Members added live are written
    // into the page, so each collection keeps a page of its own, as the local
    // database path does. Sharing it made the second collection find the
    // member already listed, report no change, and never redraw.
    const own = new Resource<Collections.Collection>(this.buildSubject(page));
    this.writePageMembers(
      own,
      filteredMembers,
      filteredMembers.length !== rawMembers.length
        ? filteredMembers.length
        : answeredTotal,
    );
    this.setPage(page, own);

    const totalMembers = own.props.totalMembers;

    if (!isNumber(totalMembers)) {
      throw new Error('Invalid collection: total-members is not a number');
    }

    const lowerBound = resource.props.totalMembersIsLowerBound === true;
    this._totalMembers = lowerBound
      ? lowerBoundTotal({
          count: totalMembers,
          page,
          pageSize: this.pageSize,
          membersOnPage: filteredMembers.length,
          previous: this._totalMembersIsLowerBound ? this._totalMembers : 0,
        })
      : totalMembers;
    this._totalMembersIsLowerBound = lowerBound;
    this._aggregates = readAggregates(resource);
  }

  /**
   * Another server listed these members, but some did not come along: an older
   * server sends none, and one without its Loro history is not kept. Start
   * their reads before a list shows them, at the server of the drive. The
   * placeholder keeps the row itself from asking the server in use.
   */
  private readRowsLeftOut(members: string[]): void {
    const { drive } = this.params;
    if (!drive || !this.askedElsewhere) return;

    for (const subject of members) {
      if (
        !isAtomicIdentifier(subject) ||
        this.isDestroyed(subject) ||
        this.store.resources
          .get(this.store.normalizeSubject(subject))
          ?.getEntries().length
      )
        continue;

      this.store
        .fetchResourceFromServer(subject, {
          drive,
          trustedServer: this.trustedServer ? this.server : undefined,
          setLoading: true,
        })
        .catch(() => undefined);
    }
  }
}

/**
 * `totalMembers` for a collection whose server count is a lower bound (it
 * stopped counting, see `totalMembersIsLowerBound`), after loading `page`.
 * Lists render `totalMembers` rows and load the page a row is on, so the
 * total has to reach past the counted members for them to go on:
 *
 * - a full page may have a next one: its last member plus one placeholder,
 *   whose page is loaded when the list gets there;
 * - a shorter page is the end of the list;
 * - an empty page ends the list at its start, but never beyond what was
 *   already known (a page asked for directly, far past the end).
 *
 * Never below the server's count.
 */
export function lowerBoundTotal({
  count,
  page,
  pageSize,
  membersOnPage,
  previous,
}: {
  count: number;
  page: number;
  pageSize: number;
  membersOnPage: number;
  /** The total before this page, if it was a lower bound too; else 0. */
  previous: number;
}): number {
  const start = page * pageSize;

  if (membersOnPage >= pageSize) {
    return Math.max(count, previous, start + membersOnPage + 1);
  }

  if (membersOnPage > 0) {
    return Math.max(count, start + membersOnPage);
  }

  return Math.max(count, Math.min(start, previous));
}

/** A member count for display: `1000+` when it is a lower bound. */
export function formatMemberCount(
  count: number,
  isLowerBound: boolean,
): string {
  return isLowerBound ? `${count}+` : `${count}`;
}

/** Reads the aggregates the server computed off a collection page. */
function readAggregates(resource: Resource): AggregateOutcome[] {
  const value = resource.get(collections.properties.aggregates);

  return Array.isArray(value) ? (value as unknown as AggregateOutcome[]) : [];
}

/**
 * Orders two members by their sort keys the way the server does, because the
 * same collection can be answered by either and the two must not disagree.
 * A row list that reshuffles depending on which side answered reads as data
 * changing under you.
 *
 *   - Missing values FIRST. The server encodes them as `TAG_NONE` (0x05),
 *     below every value tag, so they lead an ascending sort.
 *   - Ties broken by subject. The server's member key is
 *     `id || sort_key || subject`, so equal sort keys come back in subject
 *     order.
 */
function compareSortKeys(
  valA: unknown,
  valB: unknown,
  subjectA: string,
  subjectB: string,
  sortDesc: boolean,
): number {
  const aMissing = valA === null || valA === undefined;
  const bMissing = valB === null || valB === undefined;

  let cmp: number;

  if (aMissing && bMissing) {
    cmp = 0;
  } else if (aMissing) {
    cmp = -1;
  } else if (bMissing) {
    cmp = 1;
  } else {
    cmp =
      typeof valA === 'number' && typeof valB === 'number'
        ? valA - valB
        : String(valA).localeCompare(String(valB));
  }

  if (cmp === 0) {
    cmp = subjectA.localeCompare(subjectB);
  }

  return sortDesc ? -cmp : cmp;
}

/** Collections with more members than this are sorted from their JSON and only
 *  the requested page is built into resources. */
const LAZY_HYDRATE_THRESHOLD = 200;

/**
 * The sort key of each member, read from its JSON-AD without building a
 * resource. `undefined` when a key a resource would derive another way (the
 * creation time, from the genesis change) is not in the JSON, so the caller
 * builds the resources instead and gets the same order as before.
 */
/** Creation time (ms) of a JSON-AD member, as `Resource.getCreatedAt` reads it:
 *  the genesis certificate first, then the materialized `createdAt`. */
function createdAtFromJson(
  parsed: Record<string, unknown>,
): number | undefined {
  const encoded = parsed[GENESIS];

  if (typeof encoded === 'string' && encoded.length > 0) {
    try {
      const cert = decodeGenesisCert(decodeB64(encoded));

      if (cert.createdAt > 0) return cert.createdAt;
    } catch {
      // Fall through to the propval.
    }
  }

  const fromPropval = parsed[commits.properties.createdAt];

  return typeof fromPropval === 'number'
    ? normalizeLoroChangeTimestampMs(fromPropval)
    : undefined;
}

function sortKeysFromJsonAd(
  sortBy: string,
  jsonBySubject: Map<string, string>,
): Map<string, unknown> | undefined {
  const derived =
    sortBy === commits.properties.createdAt ||
    sortBy === dataBrowser.properties.sortOrder;
  const keys = new Map<string, unknown>();

  for (const [subject, json] of jsonBySubject) {
    let value: unknown;

    try {
      const parsed = JSON.parse(json) as Record<string, unknown>;

      value = parsed[sortBy];

      // Rows nobody has repositioned have no `sortOrder`: they sort by
      // creation time, which `Resource.getCreatedAt` reads from the genesis
      // certificate. Read it from the JSON too, or every page of such a table
      // (most of them) builds all its rows into resources just to sort.
      if (value === undefined && derived) {
        value = createdAtFromJson(parsed);
      }
    } catch {
      return undefined;
    }

    if (value === undefined && derived) return undefined;

    keys.set(
      subject,
      typeof value === 'number' && sortBy === commits.properties.createdAt
        ? normalizeLoroChangeTimestampMs(value)
        : value,
    );
  }

  return keys;
}

export function proxyCollection(collection: Collection): Collection {
  if (collection.__internalObject !== collection) {
    console.warn('Attempted to proxy a proxy for a collection');
  }

  return new Proxy(collection.__internalObject, {});
}
