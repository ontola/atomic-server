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
import { useEffect, useState } from 'react';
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
// with different scopes. Share only reads in progress, never a settled result.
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

/** Read the whole local index for synced drives, without a page limit.
 * The collection can also ask the server for drives not yet synced and
 * on desktop. Never send an unhosted drive's query to a server. */
async function readAssignments(store: Store, drive: string, value: string) {
  const property = taskSchema.properties.assignees;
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
  publish: (result: TaskSnapshot) => void,
) {
  const selected = new Map(
    drives.map(drive => [canonicalizeScheme(drive), drive]),
  );
  const driveBySubject = new Map<string, string>();
  // Retry only failed spellings, but show one problem per distinct drive.
  const rejected = new Map<AssignmentRead, Error>();
  const values = agentSpellings(me);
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
          const rows = await assignedSubjects(store, job.drive, job.value);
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
  const key = JSON.stringify([me, ...selected]);
  const [state, setState] = useState<TaskSnapshot & { key: string }>();

  useEffect(() => {
    const [subject, ...targets]: string[] = JSON.parse(key);
    if (!subject || !targets.length) return;

    return watchTasks(store, subject, targets, result =>
      setState({ key, ...result }),
    );
  }, [store, key]);

  // Don't paint results from a previous agent or scope while switching.
  const discovering = scope === 'all' && loading;

  if (!me || state?.key !== key) {
    return {
      subjects: [],
      driveBySubject: new Map(),
      loading: !!me && (discovering || selected.length > 0),
      failed: false,
      failures: [],
      retry: () => {},
      catalogName,
    };
  }

  return {
    subjects: state.subjects,
    driveBySubject: state.driveBySubject,
    loading: state.loading || discovering,
    failed: state.failures.length > 0,
    failures: state.failures,
    retry: state.retry,
    catalogName,
  };
}
