import { canonicalizeScheme } from '@tomic/lib';
import {
  CollectionBuilder,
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

export interface MyTasksResult {
  /** Rows whose assignees name the current agent, done or not. */
  subjects: string[];
  loading: boolean;
  /** A query failed. Keep any results the other drives returned. */
  failed: boolean;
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
    if (localOnly) throw new Error('Local tasks unavailable');
  }

  const subjects = await new CollectionBuilder(store)
    .setDrive(drive)
    .setProperty(property)
    .setValue(value)
    .setPageSize(100)
    .build()
    .getAllMembers();

  // A collection also resolves empty when its connection wait expires.
  if (
    !subjects.length &&
    !store.serverConnected &&
    !store.getClientDb() &&
    store.isLiveSyncedDrive(drive)
  ) {
    throw new Error('Task server unavailable');
  }

  return subjects;
}

/** One listener for the whole selection. In-flight queries and live changes
 * share a set so a slow drive can't clobber another drive's results. */
function watchTasks(
  store: Store,
  me: string,
  drives: string[],
  publish: (result: MyTasksResult) => void,
) {
  const done = perfSpan('myTasks.query');
  const selected = new Set(drives.map(canonicalizeScheme));
  const subjects = new Set<string>();
  const values = agentSpellings(me);
  const queue = drives.flatMap(drive =>
    values.map(value => ({ drive, value })),
  );
  let pending = queue.length;
  let failed = false;
  let cancelled = false;

  // A single query can hydrate hundreds of rows in one turn.
  let scheduled = false;

  const report = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!cancelled)
        publish({ subjects: [...subjects], loading: pending > 0, failed });
    });
  };

  const remove = (subject: string) => {
    if (subjects.delete(canonicalizeScheme(subject))) report();
  };

  const offUpdate = store.on(StoreEvents.ResourceUpdated, resource => {
    if (resource.loading || resource.error || resource.new) return;
    const subject = canonicalizeScheme(resource.subject);
    const assigned = isAssignedTo(
      resource.get(taskSchema.properties.assignees),
      me,
    );

    if (!assigned && !subjects.has(subject)) return;
    const stamp = resource.get(DRIVE);
    const drive =
      typeof stamp === 'string' ? stamp : store.driveOfSubject(subject);

    if (!assigned || !selected.has(canonicalizeScheme(drive))) {
      remove(subject);
    } else if (!subjects.has(subject)) {
      subjects.add(subject);
      report();
    }
  });
  const offRemove = store.on(StoreEvents.ResourceRemoved, remove);

  // Limit server requests even with a long list of saved drives, and show
  // results as they arrive instead of waiting for the slowest drive.
  const worker = async () => {
    while (!cancelled) {
      const job = queue.shift();
      if (!job) return;
      const rows = await assignedSubjects(store, job.drive, job.value).catch(
        () => {
          failed = true;

          return [];
        },
      );
      if (cancelled) return;

      rows.forEach(subject => subjects.add(canonicalizeScheme(subject)));
      pending--;
      report();
      if (!pending) done({ count: subjects.size, failed });
    }
  };

  for (let i = 0; i < PARALLEL_QUERIES; i++) void worker();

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
  const { drives, loading } = useAllDrives();
  const me = agent?.subject;
  const active = drive ? [drive] : [];
  const selected =
    scope === 'all' ? distinctDrives([...active, ...drives]) : active;
  const key = JSON.stringify([me, ...selected]);
  const [state, setState] = useState<MyTasksResult & { key: string }>();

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
      loading: !!me && (discovering || selected.length > 0),
      failed: false,
    };
  }

  return {
    subjects: state.subjects,
    loading: state.loading || discovering,
    failed: state.failed,
  };
}
