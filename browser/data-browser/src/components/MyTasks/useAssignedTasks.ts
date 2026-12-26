import { useToday } from '@tomic/ui/hooks/useToday';
import { useEffect, useState } from 'react';
import {
  commits,
  core,
  frequency,
  currentRoutine,
  isResourceDone,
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
import {
  driveLoadReason,
  isDriveServerDown,
} from '../../helpers/driveLoadReason';
import { shortenSubjects } from '../../helpers/shortenSubjects';
import {
  useMyTasks,
  type TaskDriveFailure,
  type TaskScope,
} from '../../hooks/useMyTasks';
import { isAssignedTo } from '../../helpers/tasks/myTasks';
import { loadedAncestors } from '../../helpers/tasks/loadedAncestors';
import { parentTask, sharedClass } from '../../helpers/tasks/subtasks';
import { onboardingTaskId } from '../../helpers/tasks/onboardingBoard';
import { useTaskSearch } from './useTaskSearch';

const SHOWN_NAMES = 3;

/** The address of the server in an `http(s)` drive subject. */
function serverHost(drive: string) {
  return /^https?:/.test(drive) ? new URL(drive).host : undefined;
}

/** Dozens of drives can fail at once, on a new device or with old drives on
 * servers that are gone. One line per server that cannot be reached, and else
 * one per reason. */
function driveIssues(
  failures: TaskDriveFailure[],
  driveName: (drive: string) => string,
  knownName: (drive: string) => string | undefined,
  canForget: (drive: string) => boolean,
): DriveLoadIssue[] {
  const groups = new Map<
    string,
    { host?: string; error: Error; drives: string[] }
  >();

  for (const { drive, error } of failures) {
    const host = isDriveServerDown(error) ? serverHost(drive) : undefined;
    const key = JSON.stringify(host ? { host } : driveLoadReason(error));
    const group = groups.get(key);
    if (group) group.drives.push(drive);
    else groups.set(key, { host, error, drives: [drive] });
  }

  return [...groups].map(([key, { host, error, drives }]) => {
    // Only drives that live at the address of a dead server. An `atomic:` drive
    // that isn't here can still be in Cloud Vault or on a team's server, and
    // the list may be the only place that names it. Without a connection no
    // server answers, which says nothing about them.
    const gone = !!host && navigator.onLine !== false;
    const forgettable = gone ? drives.filter(canForget) : [];
    const removable = forgettable.length
      ? forgettable.map(drive => ({
          subject: drive,
          name: knownName(drive),
        }))
      : undefined;

    if (host) {
      return {
        key,
        summary: `Couldn’t reach ${host}`,
        reason: drivesThere(drives, knownName),
        removable,
      };
    }

    const names = drives.map(driveName);
    const shown = names.slice(0, SHOWN_NAMES).join(', ');
    const more = names.length - SHOWN_NAMES;

    return {
      key,
      summary:
        more > 0
          ? `Couldn’t load tasks from ${shown} and ${more} more`
          : `Couldn’t load tasks from ${shown}`,
      reason: driveLoadReason(error, drives.length > 1 ? 'drives' : 'drive'),
    };
  });
}

/** How many drives, and which: by name, never by address. */
function drivesThere(
  drives: string[],
  knownName: (drive: string) => string | undefined,
): string {
  const count = drives.length;
  const names = drives.flatMap(drive => knownName(drive) ?? []);
  const shown = names.slice(0, SHOWN_NAMES).join(', ');
  const more = count - Math.min(names.length, SHOWN_NAMES);

  if (count === 1) {
    return shown ? `One drive there: ${shown}` : 'One drive there';
  }

  if (!shown) return `${count} drives there`;

  return more > 0
    ? `${count} drives there: ${shown} and ${more} more`
    : `${count} drives there: ${shown}`;
}

/** Re-check assignment as the resources load, since the original query may
 * have matched a task that was since assigned to somebody else. */
export function useAssignedTasks(
  me: string,
  scope: TaskScope = 'drive',
  query = '',
) {
  const store = useStore();
  const {
    subjects,
    loading,
    failures,
    driveBySubject,
    catalogName,
    canForget,
    retry,
  } = useMyTasks(scope);
  const resources = useResources(subjects);
  const [retrying, setRetrying] = useState(false);
  const pending =
    loading || subjects.some(subject => resources.get(subject)?.loading);
  const missing = subjects.flatMap(subject => {
    const error = resources.get(subject)?.error;
    const drive = driveBySubject.get(subject);

    return error && drive ? [{ subject, drive, error }] : [];
  });

  function knownName(drive: string) {
    const root = store.resources.get(store.normalizeSubject(drive));

    return (
      (!root?.error && root?.get(core.properties.name)) || catalogName(drive)
    );
  }

  const driveName = (drive: string) =>
    knownName(drive) || shortenSubjects(drive.split(/[?#]/)[0], 24);

  const issues = driveIssues(failures, driveName, knownName, canForget);
  // A single unreadable item doesn't mean its whole drive failed.
  const groups = new Map<
    string,
    { drive: string; reason: string; count: number }
  >();

  for (const { drive, error } of missing) {
    const reason = driveLoadReason(error, 'item');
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

        // Any of them can go to the Trash, with everything in it.
        for (const { subject: above } of loadedAncestors(
          store,
          child,
          drive ?? undefined,
        ))
          read(above, drive ?? undefined);

        const row = sharedClass(store, child);
        if (row) read(row);
        const task = parentTask(store, child);
        const gone =
          store.isDestroyed(parent) ||
          store.isTrashed(parent, drive ?? undefined, { deep: true });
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
    due: progress ? progress.due : r.get(props.dueDate),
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
