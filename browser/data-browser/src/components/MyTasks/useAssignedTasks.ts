import { useToday } from '@tomic/ui/hooks/useToday';
import { useEffect, useState } from 'react';
import {
  commits,
  core,
  frequency,
  currentRoutine,
  isResourceDone,
  routineDue,
  subtaskIsDone,
  StoreEvents,
  canonicalizeScheme,
  taskSchema,
  useResources,
  useStore,
  type Resource,
  type Store,
} from '@tomic/react';
import type { DriveLoadIssue } from '../Drives/DriveLoadNotice';
import { driveLoadReason } from '../../helpers/driveLoadReason';
import { shortenSubjects } from '../../helpers/shortenSubjects';
import { useMyTasks, type TaskScope } from '../../hooks/useMyTasks';
import { isAssignedTo } from '../../helpers/tasks/myTasks';
import { parentTask, sharedClass } from '../../helpers/tasks/subtasks';
import { onboardingTaskId } from '../../helpers/tasks/onboardingBoard';
import { useTaskSearch } from './useTaskSearch';

/** Re-check assignment as the resources load, since the original query may
 * have matched a task that was since assigned to somebody else. */
export function useAssignedTasks(
  me: string,
  scope: TaskScope = 'drive',
  query = '',
) {
  const store = useStore();
  const { subjects, loading, failures, driveBySubject, catalogName, retry } =
    useMyTasks(scope);
  const resources = useResources(subjects);
  const [retrying, setRetrying] = useState(false);
  const pending =
    loading || subjects.some(subject => resources.get(subject)?.loading);
  const missing = subjects.flatMap(subject => {
    const error = resources.get(subject)?.error;
    const drive = driveBySubject.get(subject);

    return error && drive ? [{ subject, drive, error }] : [];
  });

  function driveName(drive: string) {
    const root = store.resources.get(store.normalizeSubject(drive));
    const name = !root?.error && root?.get(core.properties.name);

    return (
      name || catalogName(drive) || shortenSubjects(drive.split(/[?#]/)[0], 24)
    );
  }

  const issues: DriveLoadIssue[] = failures.map(({ drive, error }) => ({
    key: drive,
    summary: `Couldn’t load tasks from ${driveName(drive)}`,
    reason: driveLoadReason(error),
  }));
  // A single unreadable item doesn't mean its whole drive failed.
  const groups = new Map<
    string,
    { drive: string; reason: string; count: number }
  >();

  for (const { drive, error } of missing) {
    const reason = driveLoadReason(error);
    const key = JSON.stringify([drive, reason]);
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { drive, reason, count: 1 });
  }

  for (const [key, group] of groups) {
    const { drive, reason, count } = group;
    const name = driveName(drive);
    issues.push({
      key,
      summary:
        count === 1
          ? `Couldn’t open one task in ${name}`
          : `Couldn’t open ${count} tasks in ${name}`,
      reason,
    });
  }

  async function retryMissing() {
    retry();
    if (!missing.length) return;
    setRetrying(true);

    // Keep individual failures visible and bound concurrent retries.
    for (let i = 0; i < missing.length; i += 4) {
      await Promise.allSettled(
        missing
          .slice(i, i + 4)
          .map(({ drive, subject }) => retryTask(store, drive, subject)),
      );
    }

    setRetrying(false);
  }

  const assigned = subjects
    .map(subject => resources.get(subject))
    .filter(
      (r): r is Resource =>
        !!r &&
        !r.error &&
        !r.loading &&
        isAssignedTo(r.get(taskSchema.properties.assignees), me),
    );
  const today = useToday();
  const parents = useParents(store, assigned, driveBySubject);
  const found = useTaskSearch(assigned, query);
  const tasks = found.flatMap(row => {
    const parent = parents.get(row.subject);
    const task = {
      ...taskFromResource(row, today, me, parent?.task),
      drive: driveBySubject.get(row.subject),
    };
    if (parent?.gone) return [];

    // An open subtask of a finished task is no work, and not done either.
    return parent?.task &&
      isClosed(taskFromResource(parent.task, today, me)) &&
      !isClosed(task)
      ? []
      : [task];
  });

  return {
    tasks,
    pending,
    loadNotice: issues.length
      ? { issues, retry: retryMissing, busy: loading || retrying }
      : undefined,
  };
}

const isClosed = (task: ReturnType<typeof taskFromResource>) =>
  !!task.skipped || isResourceDone(task.completedAt, task.status);

interface Parent {
  /** The task this one is a subtask of. */
  task?: Resource;
  /** Deleted or in the Trash. The next query leaves its children out too. */
  gone: boolean;
}

/** What the parent of each task says about it, live. Rows of the same table
 * share one read. */
function useParents(
  store: Store,
  tasks: Resource[],
  driveBySubject: ReadonlyMap<string, string>,
) {
  const [parents, setParents] = useState<ReadonlyMap<string, Parent>>(
    new Map(),
  );
  const key = JSON.stringify(
    tasks.map(task => [
      task.subject,
      task.get(core.properties.parent),
      driveBySubject.get(task.subject),
    ]),
  );

  useEffect(() => {
    const children: [string, string | null, string | null][] = JSON.parse(key);
    const watched = new Map<string, () => void>();
    let scheduled = false;
    let stopped = false;

    // Route a miss by the drive of the task: its parent isn't stamped yet.
    const read = (subject: string, drive?: string) => {
      if (watched.has(subject)) return;
      watched.set(subject, store.subscribe(subject, schedule));
      store.getResourceLoading(subject, { drive });
    };

    const publish = () => {
      scheduled = false;
      if (stopped) return;
      const next = new Map<string, Parent>();

      for (const [subject, parent, drive] of children) {
        const child = store.resources.get(store.normalizeSubject(subject));
        if (!parent || !child) continue;
        read(parent, drive ?? undefined);
        const row = sharedClass(store, child);
        if (row) read(row);
        const task = parentTask(store, child);
        const gone =
          store.isDestroyed(parent) ||
          store.isTrashed(parent, drive ?? undefined);
        if (task || gone) next.set(subject, { task, gone });
      }

      setParents(previous => (previous.size || next.size ? next : previous));
    };

    function schedule() {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(publish);
    }

    publish();
    const offRemoved = store.on(StoreEvents.ResourceRemoved, removed => {
      if (children.some(([, parent]) => parent && same(parent, removed)))
        schedule();
    });

    return () => {
      stopped = true;
      offRemoved();
      watched.forEach(off => off());
    };
  }, [store, key]);

  return parents;
}

const same = (a: string, b: string) =>
  canonicalizeScheme(a) === canonicalizeScheme(b);

// An errored resource may not have its drive stamp yet. Route the read by
// the drive that returned the subject, and keep unhosted data local.
async function retryTask(store: Store, drive: string, subject: string) {
  if (
    store.noServer ||
    store.isUnhostedDrive(drive) ||
    store.isUnhostedSubject(subject)
  ) {
    return store.getLocalResource(subject);
  }

  return store.fetchResourceFromServer(subject, { drive });
}

export function taskFromResource(
  r: Resource,
  today: string,
  me?: string,
  parent?: Resource,
) {
  const props = taskSchema.properties;
  const repeat = frequency(r.get(props.repeat));
  const status = r.get(props.status);
  const completedAt = r.get(props.completedAt);
  const progress = currentRoutine(r, today, me);
  const round = parent && currentRoutine(parent, today, me);
  // The tick of a subtask from an earlier round of its parent.
  const stale = round && !subtaskIsDone(r, round, today, me);

  return {
    subject: r.subject,
    repeat,
    onboardingStep: onboardingTaskId(r.get(core.properties.localId)),
    due: repeat
      ? routineDue(repeat, today, r.get(props.repeatOn))
      : r.get(props.dueDate),
    status: progress || stale ? undefined : status,
    skipped: progress?.skipped,
    completedAt: progress
      ? progress.completedAt
      : stale
        ? undefined
        : completedAt,
    createdAt: r.get(commits.properties.createdAt) as number | undefined,
  };
}
