import { frequency, frequencies } from '../helpers/tasks/routines';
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
  type Store,
} from '@tomic/react';
import { useEffect, useMemo, useState } from 'react';
import { useSettings } from '../helpers/AppSettings';
import { distinctDrives } from '../helpers/driveSubjects';
import { agentSpellings, isAssignedTo } from '../helpers/tasks/myTasks';
import { useAllDrives } from './useAllDrives';

export type TaskScope = 'drive' | 'all' | 'routines';

export interface TaskDriveFailure {
  drive: string;
  error: Error;
}

interface AssignmentRead {
  drive: string;
  value: string;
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

// The sidebar and full page can ask for the same drive simultaneously, even
// with different scopes. Share reads in progress; settled results live in
// `lastSettled` and are only shown until a fresh read replaces them.
const pendingReads = new WeakMap<Store, Map<string, Promise<string[]>>>();

function assignedSubjects(
  store: Store,
  drive: string,
  value: string,
  property: string,
) {
  let reads = pendingReads.get(store);

  if (!reads) {
    reads = new Map();
    pendingReads.set(store, reads);
  }

  // The current and legacy agent spellings are distinct index queries.
  const key = JSON.stringify([drive, property, value]);
  const existing = reads.get(key);
  if (existing) return existing;

  const request = readAssignments(store, drive, value, property).finally(() =>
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

/** Read the whole local index for synced drives, without a page limit.
 * The collection can also ask the server for drives not yet synced and
 * on desktop. Never send an unhosted drive's query to a server. */
async function readAssignments(
  store: Store,
  drive: string,
  value: string,
  property: string,
) {
  const localOnly = store.isUnhostedDrive(drive);

  if (localOnly || store.hasCompletedDriveSyncFor(drive)) {
    await store.waitForClientDb();
    const result = await store.queryLocalDb({ drive, property, value });
    if (result) return result.subjects;
    if (localOnly)
      throw new AtomicError(NOT_AVAILABLE_LOCALLY_MESSAGE, ErrorType.Transport);
  }

  const subjects = await new CollectionBuilder(store)
    .setDrive(drive)
    .setProperty(property)
    .setValue(value)
    .setPageSize(100)
    .build({ throwOnError: true })
    .getAllMembers();

  // A collection also resolves empty when its connection wait expires.
  if (
    !subjects.length &&
    !store.serverConnected &&
    !store.getClientDb() &&
    store.isLiveSyncedDrive(drive)
  ) {
    throw new AtomicError('Task server unavailable', ErrorType.Transport);
  }

  return subjects;
}

/** One listener for the whole selection. In-flight queries and live changes
 * share a map so a slow drive can't clobber another drive's results. */
function watchTasks(
  store: Store,
  me: string,
  drives: string[],
  routines: boolean,
  publish: (result: TaskSnapshot) => void,
) {
  const selected = new Map(
    drives.map(drive => [canonicalizeScheme(drive), drive]),
  );
  const driveBySubject = new Map<string, string>();
  // Retry only failed spellings, but show one problem per distinct drive.
  const rejected = new Map<AssignmentRead, Error>();
  const property = routines
    ? taskSchema.properties.repeat
    : taskSchema.properties.assignees;
  const values = routines ? frequencies : agentSpellings(me);
  let pending = 0;
  let cancelled = false;

  function retry() {
    if (cancelled || pending || !rejected.size) return;
    run([...rejected.keys()]);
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

      for (const [{ drive }, error] of rejected) {
        failures.set(drive, { drive, error });
      }

      publish({
        subjects: [...driveBySubject.keys()],
        driveBySubject: new Map(driveBySubject),
        loading: pending > 0,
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
    const subject = canonicalizeScheme(resource.subject);
    const assigned = routines
      ? !!frequency(resource.get(property))
      : isAssignedTo(resource.get(taskSchema.properties.assignees), me);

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

  // Limit server requests even with a long list of saved drives, and show
  // results as they arrive instead of waiting for the slowest drive.
  function run(queue: AssignmentRead[]) {
    const done = perfSpan('myTasks.query');
    pending = queue.length;

    const worker = async () => {
      while (!cancelled) {
        const job = queue.shift();
        if (!job) return;

        try {
          const rows = await assignedSubjects(
            store,
            job.drive,
            job.value,
            property,
          );
          if (cancelled) return;
          rejected.delete(job);

          for (const subject of rows) {
            driveBySubject.set(canonicalizeScheme(subject), job.drive);
          }
        } catch (error) {
          if (cancelled) return;
          rejected.set(job, asError(error));
        }

        pending--;
        report();
        if (!pending)
          done({ count: driveBySubject.size, failed: rejected.size > 0 });
      }
    };

    for (let i = 0; i < PARALLEL_QUERIES; i++) void worker();
  }

  run(drives.flatMap(drive => values.map(value => ({ drive, value }))));

  return () => {
    cancelled = true;
    offUpdate();
    offRemove();
  };
}

/** The active drive is included even before it appears in the switcher. */
export function useMyTasks(scope: TaskScope): MyTasksResult {
  const store = useStore();
  const { agent, drive } = useSettings();
  const { drives, loading, catalogName } = useAllDrives();
  const me = agent?.subject;
  const active = drive ? [drive] : [];
  const selected =
    scope === 'all' ? distinctDrives([...active, ...drives]) : active;
  const key = JSON.stringify([me, scope, ...selected]);
  // Not the drive list: it grows while 'all' discovers drives.
  const cacheKey = JSON.stringify([me, scope, drive]);
  const [state, setState] = useState<TaskSnapshot & { key: string }>();

  useEffect(() => {
    const [subject, mode, ...targets]: string[] = JSON.parse(key);
    if (!subject || !targets.length) return;

    return watchTasks(store, subject, targets, mode === 'routines', result =>
      setState({ key, ...result }),
    );
  }, [store, key]);

  // Don't paint results from a previous agent or scope while switching.
  const discovering = scope === 'all' && loading;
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
