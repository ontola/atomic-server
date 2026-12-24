import { canonicalizeScheme } from '@tomic/lib';
import {
  asError,
  AtomicError,
  CollectionBuilder,
  ErrorType,
  NOT_AVAILABLE_LOCALLY_MESSAGE,
  perfSpan,
  StoreEvents,
  taskSchema,
  useStore,
  withDeadline,
  withinTime,
  type Store,
} from '@tomic/react';
import { useContext, useEffect, useMemo, useState } from 'react';
import { TaskDrivesContext } from '../embed/taskDrives';
import { useSettings } from '../helpers/AppSettings';
import { distinctDrives } from '../helpers/driveSubjects';
import { agentSpellings, isAssignedTo } from '../helpers/tasks/myTasks';
import { useAllDrives } from './useAllDrives';

export type TaskScope = 'drive' | 'all';

export interface TaskDriveFailure {
  drive: string;
  error: Error;
}

interface AssignmentRead {
  drive: string;
  value: string;
}

/** What was known of the drive when a read of it began, and why it failed. */
interface Rejection extends Availability {
  error: Error;
}

interface Availability {
  /** The root is in the store. */
  loaded: boolean;
  synced: boolean;
}

interface TaskSnapshot {
  /** Rows whose assignees name the current agent, done or not. */
  subjects: string[];
  /** Available even if loading a row itself fails. */
  driveBySubject: ReadonlyMap<string, string>;
  loading: boolean;
  failures: TaskDriveFailure[];
  retry: () => void;
}

export interface MyTasksResult extends TaskSnapshot {
  failed: boolean;
  catalogName: (drive: string) => string | undefined;
}

const DRIVE = 'https://atomicdata.dev/properties/drive';
const PARALLEL_QUERIES = 4;
// A plain HTTP request to another server has no time limit of its own.
const OWN_SERVER_DEADLINE_MS = 15_000;
const LOCAL_DEADLINE_MS = 3000;

// The sidebar and full page can ask for the same drive simultaneously, even
// with different scopes. Share reads in progress; settled results live in
// `lastSettled` and are only shown until a fresh read replaces them.
const pendingReads = new WeakMap<Store, Map<string, Promise<string[]>>>();

function assignedSubjects(store: Store, drive: string, value: string) {
  let reads = pendingReads.get(store);

  if (!reads) {
    reads = new Map();
    pendingReads.set(store, reads);
  }

  // The current and legacy agent spellings are distinct index queries.
  const key = JSON.stringify([drive, value]);
  const existing = reads.get(key);
  if (existing) return existing;

  const request = readAssignments(store, drive, value).finally(() =>
    reads.delete(key),
  );
  reads.set(key, request);

  return request;
}

/** The last complete answer per agent, scope and open drive. Opening My
 * tasks again shows it at once while the queries run again, instead of
 * skeletons until the slowest drive answers. */
const lastSettled = new WeakMap<Store, Map<string, Map<string, string>>>();

function settledFor(store: Store) {
  let cache = lastSettled.get(store);

  if (!cache) {
    cache = new Map();
    lastSettled.set(store, cache);
  }

  return cache;
}

const rootOf = (store: Store, drive: string) =>
  store.resources.get(store.normalizeSubject(drive));

const availability = (store: Store, drive: string): Availability => ({
  loaded: !!rootOf(store, drive)?.isReady(),
  synced: store.hasCompletedDriveSyncFor(drive),
});

/** A server answers a query about a drive it does not hold with an empty list.
 * Its root tells that apart from a drive without tasks. */
async function requireDriveRoot(store: Store, drive: string, own: boolean) {
  const cached = rootOf(store, drive);
  if (cached?.isReady()) return;

  // An error in the store can be old, or come from another server than the
  // drive's own. Ask again, or a retry would keep repeating it.
  const root =
    own || cached?.error
      ? await store.fetchResourceFromServer(drive, { drive })
      : await store.getResource(drive);
  if (root.error) throw root.error;
}

/** Read the whole local index for synced drives, without a page limit.
 * The collection can also ask the server for drives not yet synced and
 * on desktop. Never send an unhosted drive's query to a server. */
async function readAssignments(store: Store, drive: string, value: string) {
  const property = taskSchema.properties.assignees;
  const localOnly = store.noServer || store.isUnhostedDrive(drive);

  if (localOnly || store.hasCompletedDriveSyncFor(drive)) {
    await store.waitForClientDb();
    const result = await store.queryLocalDb({ drive, property, value });
    if (result) return result.subjects;
    if (localOnly)
      throw new AtomicError(NOT_AVAILABLE_LOCALLY_MESSAGE, ErrorType.Transport);
  }

  const route = store.routeOf(drive);

  if (route.at === 'server' && store.isForeignOriginSubject(route.url)) {
    return readFromOwnServer(store, route.url, drive, value);
  }

  const subjects = await assignmentQuery(store, drive, value)
    .build({ throwOnError: true })
    .getAllMembers();

  if (subjects.length) return subjects;

  // A collection also resolves empty when its connection wait expires.
  if (
    !store.serverConnected &&
    !store.getClientDb() &&
    store.isLiveSyncedDrive(drive)
  ) {
    throw new AtomicError('Task server unavailable', ErrorType.Transport);
  }

  await requireDriveRoot(store, drive, false);

  return subjects;
}

function assignmentQuery(
  store: Store,
  drive: string,
  value: string,
  server?: string,
) {
  return new CollectionBuilder(store, server)
    .setDrive(drive)
    .setProperty(taskSchema.properties.assignees)
    .setValue(value)
    .setPageSize(100);
}

/** The drive is kept by another server than the connected one, which cannot
 * answer for it. The rows come along: reading them one by one would ask the
 * connected server. */
async function readFromOwnServer(
  store: Store,
  server: string,
  drive: string,
  value: string,
) {
  const property = taskSchema.properties.assignees;
  // What this device holds of the drive, such as a task that waits to be sent.
  const local = withDeadline(
    store.queryLocalDb({ drive, property, value }),
    LOCAL_DEADLINE_MS,
    null,
  ).then(result => result?.subjects ?? []);

  try {
    const remote = await withinTime(
      assignmentQuery(store, drive, value, server)
        .setIncludeNested(true)
        .build({ throwOnError: true })
        .getAllMembers(),
      OWN_SERVER_DEADLINE_MS,
    );
    const subjects = [...new Set([...remote, ...(await local)])];

    if (!subjects.length) {
      await withinTime(
        requireDriveRoot(store, drive, true),
        OWN_SERVER_DEADLINE_MS,
      );
    }

    return subjects;
  } catch (error) {
    const subjects = await local;
    if (subjects.length) return subjects;
    throw error;
  }
}

/** One listener for the whole selection. In-flight queries and live changes
 * share a map so a slow drive can't clobber another drive's results. */
function watchTasks(
  store: Store,
  me: string,
  drives: string[],
  publish: (result: TaskSnapshot) => void,
) {
  const selected = new Map(
    drives.map(drive => [canonicalizeScheme(drive), drive]),
  );
  const driveBySubject = new Map<string, string>();
  // Retry only failed spellings, but show one problem per distinct drive.
  const rejected = new Map<AssignmentRead, Rejection>();
  const queue: AssignmentRead[] = [];
  const active = new Set<AssignmentRead>();
  const values = agentSpellings(me);
  let workers = 0;
  let done: ReturnType<typeof perfSpan> | undefined;
  let cancelled = false;

  function retry() {
    if (cancelled || active.size || !rejected.size) return;
    run([...rejected.keys()]);
    report();
  }

  /** Ask again for a drive that failed and has become available since: its
   * root loaded, or its sync finished. Each counts only when it was not so
   * yet as the failed read began, so a read that keeps failing cannot start
   * itself again. */
  function recover() {
    if (cancelled || !rejected.size) return;
    const ready = [...rejected].filter(([job, before]) => {
      if (active.has(job)) return false;
      const now = availability(store, job.drive);

      return (now.loaded && !before.loaded) || (now.synced && !before.synced);
    });
    if (!ready.length) return;
    run(ready.map(([job]) => job));
    report();
  }

  // A single query can hydrate hundreds of rows in one turn.
  let scheduled = false;

  const report = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (cancelled) return;
      const failures = new Map<string, TaskDriveFailure>();

      for (const [{ drive }, { error }] of rejected) {
        failures.set(drive, { drive, error });
      }

      publish({
        subjects: [...driveBySubject.keys()],
        driveBySubject: new Map(driveBySubject),
        loading: active.size > 0,
        failures: [...failures.values()],
        retry,
      });
    });
  };

  const remove = (subject: string) => {
    if (driveBySubject.delete(canonicalizeScheme(subject))) report();
  };

  const offUpdate = store.on(StoreEvents.ResourceUpdated, resource => {
    if (resource.loading || resource.error || resource.new) return;
    recover();
    const subject = canonicalizeScheme(resource.subject);
    const assigned = isAssignedTo(
      resource.get(taskSchema.properties.assignees),
      me,
    );

    if (!assigned && !driveBySubject.has(subject)) return;
    const stamp = resource.get(DRIVE);
    const drive =
      typeof stamp === 'string' ? stamp : store.driveOfSubject(subject);

    const source = selected.get(canonicalizeScheme(drive));

    if (!assigned || !source) {
      remove(subject);
    } else if (driveBySubject.get(subject) !== source) {
      driveBySubject.set(subject, source);
      report();
    }
  });
  const offRemove = store.on(StoreEvents.ResourceRemoved, remove);
  const offSync = store.on(StoreEvents.SyncStatusChanged, recover);

  // Limit server requests even with a long list of saved drives, and show
  // results as they arrive instead of waiting for the slowest drive.
  function run(jobs: AssignmentRead[]) {
    if (!active.size) done = perfSpan('myTasks.query');

    for (const job of jobs) {
      active.add(job);
      queue.push(job);
    }

    const free = Math.min(PARALLEL_QUERIES - workers, queue.length);
    for (let i = 0; i < free; i++) void work();
  }

  async function work() {
    workers++;

    while (!cancelled) {
      const job = queue.shift();
      if (!job) break;
      const before = availability(store, job.drive);

      try {
        const rows = await assignedSubjects(store, job.drive, job.value);
        if (cancelled) return;
        rejected.delete(job);

        for (const subject of rows) {
          driveBySubject.set(canonicalizeScheme(subject), job.drive);
        }
      } catch (error) {
        if (cancelled) return;
        rejected.set(job, { error: asError(error), ...before });
      }

      active.delete(job);
      report();
      if (!active.size)
        done?.({ count: driveBySubject.size, failed: rejected.size > 0 });
      // It may have become available while this read was still failing.
      recover();
    }

    workers--;
  }

  run(drives.flatMap(drive => values.map(value => ({ drive, value }))));

  return () => {
    cancelled = true;
    offUpdate();
    offRemove();
    offSync();
  };
}

/** The active drive is included even before it appears in the switcher. */
export function useMyTasks(scope: TaskScope): MyTasksResult {
  const store = useStore();
  const { agent, drive } = useSettings();
  const { drives, loading, catalogName } = useAllDrives();
  const taskDrives = useContext(TaskDrivesContext);
  const me = agent?.subject;
  const active = drive ? [drive] : [];
  const selected =
    scope === 'all'
      ? distinctDrives([...active, ...(taskDrives ?? drives)])
      : active;
  const key = JSON.stringify([me, ...selected]);
  // Not the drive list: it grows while 'all' discovers drives.
  const cacheKey = JSON.stringify([me, scope, drive]);
  const [state, setState] = useState<TaskSnapshot & { key: string }>();

  useEffect(() => {
    const [subject, ...targets]: string[] = JSON.parse(key);
    if (!subject || !targets.length) return;

    return watchTasks(store, subject, targets, result =>
      setState({ key, ...result }),
    );
  }, [store, key]);

  // Don't paint results from a previous agent or scope while switching.
  const discovering = scope === 'all' && !taskDrives && loading;
  const fresh = me && state?.key === key ? state : undefined;
  const settled =
    !!fresh && !fresh.loading && !discovering && !fresh.failures.length;

  useEffect(() => {
    if (settled && fresh)
      settledFor(store).set(cacheKey, new Map(fresh.driveBySubject));
  }, [store, cacheKey, settled, fresh]);

  // Until the new reads settle, keep showing what the last ones found, minus
  // rows the store dropped or can't read. The caller re-checks the assignees
  // of each loaded row, and the fresh result replaces this once it settles.
  const cached = settled ? undefined : settledFor(store).get(cacheKey);
  const remembered = useMemo(() => {
    if (!cached) return undefined;
    const driveBySubject = new Map<string, string>();

    for (const [subject, source] of cached) {
      const known = store.resources.get(store.normalizeSubject(subject));
      if (known && !known.error) driveBySubject.set(subject, source);
    }

    // Nothing left to show: wait for the reads rather than claim no tasks.
    if (cached.size && !driveBySubject.size) return undefined;

    for (const [subject, source] of fresh?.driveBySubject ?? []) {
      driveBySubject.set(subject, source);
    }

    return { subjects: [...driveBySubject.keys()], driveBySubject };
  }, [store, cached, fresh]);
  const shown = remembered ?? fresh;

  return {
    subjects: shown?.subjects ?? [],
    driveBySubject: shown?.driveBySubject ?? new Map(),
    // A remembered answer is shown as one: no skeleton, real counts.
    loading:
      !remembered &&
      (fresh
        ? fresh.loading || discovering
        : !!me && (discovering || selected.length > 0)),
    failed: !!fresh?.failures.length,
    failures: fresh?.failures ?? [],
    retry: fresh?.retry ?? (() => {}),
    catalogName,
  };
}
