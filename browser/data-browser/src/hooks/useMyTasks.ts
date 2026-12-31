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
  type Resource,
  type Store,
} from '@tomic/react';
import { useContext, useEffect, useMemo, useState } from 'react';
import { TaskDrivesContext } from '../embed/taskDrives';
import { useSettings } from '../helpers/AppSettings';
import { distinctDrives, sameDrive } from '../helpers/driveSubjects';
import { locateDesktopDrive } from '../helpers/managed/desktopDrive';
import { getHomeDrive } from '../helpers/homeDrive';
import { loadedAncestors } from '../helpers/tasks/loadedAncestors';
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

/** Shares what the reads of one run ask about a drive, whatever the agent
 * spelling. A retry is a new run and asks again. */
type Once = <T>(drive: string, ask: () => T) => T;

function askOnce(): Once {
  const answers = new Map<string, unknown>();

  return <T>(drive: string, ask: () => T): T => {
    if (!answers.has(drive)) answers.set(drive, ask());

    return answers.get(drive) as T;
  };
}

/** What was known of the drive when a read of it began, and why it failed. */
interface Rejection extends Availability {
  error: Error;
}

interface Availability {
  /** The root is in the store. */
  loaded: boolean;
  synced: boolean;
  /** The server that keeps it. */
  host: string | undefined;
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
  /** Whether this list holds the person's own drives, so one can be taken off
   * it. Not for the personal drive, nor for one no server hosts: nothing else
   * lists that. */
  canForget: (drive: string) => boolean;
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

function assignedSubjects(
  store: Store,
  drive: string,
  value: string,
  once: Once,
) {
  let reads = pendingReads.get(store);

  if (!reads) {
    reads = new Map();
    pendingReads.set(store, reads);
  }

  // The current and legacy agent spellings are distinct index queries.
  const key = JSON.stringify([drive, value]);
  const existing = reads.get(key);
  if (existing) return existing;

  const request = readAssignments(store, drive, value, once).finally(() =>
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

const availability = (store: Store, drive: string): Availability => ({
  loaded: !!store.resources.get(store.normalizeSubject(drive))?.isReady(),
  synced: store.hasCompletedDriveSyncFor(drive),
  host: store.getKnownDriveServer(drive),
});

/** A server answers a query about a drive it does not hold with an empty list.
 * Its own root tells that apart from a drive without tasks. The copy in the
 * store does not: it may have come from another server than the one that
 * answered. */
async function requireDriveRoot(store: Store, drive: string, server?: string) {
  if (
    !server &&
    !store.serverConnected &&
    !store.isForeignOriginSubject(drive)
  ) {
    // This device answered the query.
    const root = await store.getResource(drive);
    if (root.error) throw root.error;

    return;
  }

  const root = await withinTime(
    store.fetchResourceFromServer(drive, {
      drive,
      trustedServer: server,
      noWebSocket: true,
      transient: true,
    }),
    OWN_SERVER_DEADLINE_MS,
  );
  if (root.error) throw root.error;
}

/** Read the whole local index for synced drives, without a page limit.
 * The collection can also ask the server for drives not yet synced and
 * on desktop. Never send an unhosted drive's query to a server. */
async function readAssignments(
  store: Store,
  drive: string,
  value: string,
  once: Once,
) {
  const property = taskSchema.properties.assignees;
  const localOnly = store.noServer || store.isUnhostedDrive(drive);

  if (localOnly || store.hasCompletedDriveSyncFor(drive)) {
    await store.waitForClientDb();
    const result = await store.queryLocalDb({ drive, property, value });
    if (result) return result.subjects;
    if (localOnly)
      throw new AtomicError(NOT_AVAILABLE_LOCALLY_MESSAGE, ErrorType.Transport);
  }

  // The desktop app has a node of its own beside the connected server.
  const holder = await once(drive, () => locateDesktopDrive(store, drive));
  const route = store.routeOf(drive);
  const own = route.at === 'server' ? route.url : undefined;

  if (holder) {
    // The live query is for the connected server and the drives it keeps.
    if (
      store.isForeignOriginSubject(holder) ||
      (own && store.isForeignOriginSubject(own)) ||
      !store.serverConnected
    )
      return readFromServer(store, holder, drive, value);
  } else if (own && store.isForeignOriginSubject(own)) {
    return readFromServer(store, own, drive, value, () =>
      once(drive + '#root', () => requireDriveRoot(store, drive, own)),
    );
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

  if (!holder)
    await once(drive + '#root', () => requireDriveRoot(store, drive));

  return subjects;
}

/** What this device holds of the drive, such as a task that waits to be sent:
 * the server does not know it yet, which is no reason to leave it out. */
async function localAssignments(
  store: Store,
  drive: string,
  value: string,
  deadline: number,
) {
  const property = taskSchema.properties.assignees;
  const result = await withDeadline(
    store
      .waitForClientDb()
      .then(() => store.queryLocalDb({ drive, property, value })),
    deadline,
    null,
  );

  return result?.subjects ?? [];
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
 * connected server. `confirmEmpty` rejects when that server does not have the
 * drive; leave it out when it is known to. */
async function readFromServer(
  store: Store,
  server: string,
  drive: string,
  value: string,
  confirmEmpty?: () => Promise<void>,
) {
  const local = localAssignments(store, drive, value, LOCAL_DEADLINE_MS);

  try {
    const remote = await withinTime(
      assignmentQuery(store, drive, value, server)
        .setIncludeNested(true)
        .build({ throwOnError: true, trustedServer: true })
        .getAllMembers(),
      OWN_SERVER_DEADLINE_MS,
    );
    const subjects = [...new Set([...remote, ...(await local)])];

    if (!subjects.length) await confirmEmpty?.();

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
  const queue: { job: AssignmentRead; once: Once }[] = [];
  const active = new Set<AssignmentRead>();
  let localReads = 0;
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
   * root loaded, its sync finished, or another server turned out to keep it
   * and is connected. Each counts only when it was not so
   * yet as the failed read began, so a read that keeps failing cannot start
   * itself again. */
  function recover() {
    if (cancelled || !rejected.size) return;
    const ready = [...rejected].filter(([job, before]) => {
      if (active.has(job)) return false;
      const now = availability(store, job.drive);

      return (
        (now.loaded && !before.loaded) ||
        (now.synced && !before.synced) ||
        (!!now.host && now.host !== before.host && store.serverConnected)
      );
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
        // Nothing found is only an answer once this device was asked too.
        loading: active.size > 0 || (localReads > 0 && !driveBySubject.size),
        // In the order of the list, not of which server answered first.
        failures: drives.flatMap(drive => failures.get(drive) ?? []),
        retry,
      });
    });
  };

  const remove = (subject: string) => {
    if (driveBySubject.delete(canonicalizeScheme(subject))) report();
  };

  // Tasks to look at again once this parent is loaded.
  const waiting = new Map<string, Set<string>>();

  const check = (resource: Resource) => {
    const subject = canonicalizeScheme(resource.subject);
    const stamp = resource.get(DRIVE);
    const drive =
      typeof stamp === 'string' ? stamp : store.driveOfSubject(subject);
    const assigned = isAssignedTo(
      resource.get(taskSchema.properties.assignees),
      me,
    );

    if (!assigned && !driveBySubject.has(subject)) return;
    const source = selected.get(canonicalizeScheme(drive));
    if (!assigned || !source) return remove(subject);
    // Read first, so that the Trash is looked for on the right server.
    const last = loadedAncestors(store, resource, source).at(-1);
    // A new query leaves out what is in the Trash, also deeper inside it.
    if (store.isTrashed(resource, source, { deep: true }))
      return remove(subject);

    if (last?.loading) {
      const parent = canonicalizeScheme(last.subject);
      waiting.set(parent, (waiting.get(parent) ?? new Set()).add(subject));
      // The query may have left it out for being in the Trash.
      if (!driveBySubject.has(subject)) return;
    }

    if (driveBySubject.get(subject) !== source) {
      driveBySubject.set(subject, source);
      report();
    }
  };

  const offUpdate = store.on(StoreEvents.ResourceUpdated, resource => {
    if (resource.loading || resource.new) return;

    if (!resource.error) {
      recover();
      check(resource);
    }

    // A parent that can't be read says nothing about the Trash.
    if (!waiting.size) return;
    const subject = canonicalizeScheme(resource.subject);
    const tasks = waiting.get(subject);
    waiting.delete(subject);

    for (const task of tasks ?? []) {
      const row = store.resources.get(store.normalizeSubject(task));
      if (row && !row.loading && !row.error) check(row);
    }
  });
  const offRemove = store.on(StoreEvents.ResourceRemoved, remove);
  const offSync = store.on(StoreEvents.SyncStatusChanged, recover);

  // Limit server requests even with a long list of saved drives, and show
  // results as they arrive instead of waiting for the slowest drive.
  function run(jobs: AssignmentRead[]) {
    if (!active.size) done = perfSpan('myTasks.query');

    const once = askOnce();

    for (const job of jobs) {
      active.add(job);
      queue.push({ job, once });
    }

    const free = Math.min(PARALLEL_QUERIES - workers, queue.length);
    for (let i = 0; i < free; i++) void work();
  }

  /** Right after a page load the server can lack what this device still has to
   * send, and the local database takes seconds to answer. So its rows are added
   * when they come, and do not hold up those of the server. */
  async function addLocal({ drive, value }: AssignmentRead) {
    localReads++;
    const rows = await localAssignments(
      store,
      drive,
      value,
      OWN_SERVER_DEADLINE_MS,
    ).catch(() => []);
    localReads--;
    if (cancelled) return;

    for (const subject of rows) {
      driveBySubject.set(canonicalizeScheme(subject), drive);
    }

    report();
  }

  async function work() {
    workers++;

    while (!cancelled) {
      const next = queue.shift();
      if (!next) break;
      const { job, once } = next;
      const before = availability(store, job.drive);

      try {
        const rows = await assignedSubjects(store, job.drive, job.value, once);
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

  const reads = drives.flatMap(drive =>
    values.map(value => ({ drive, value })),
  );
  run(reads);

  for (const read of reads) {
    const { drive } = read;
    // These are read from this device already.
    const isLocal =
      store.noServer ||
      store.isUnhostedDrive(drive) ||
      store.hasCompletedDriveSyncFor(drive);
    if (!isLocal) void addLocal(read);
  }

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
  const { drives, loading, catalogName, privateDrive } = useAllDrives();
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
    canForget: subject =>
      !taskDrives &&
      !sameDrive(subject, privateDrive) &&
      // Every list has it, whatever was removed.
      !sameDrive(subject, getHomeDrive()) &&
      !store.isUnhostedDrive(subject),
  };
}
