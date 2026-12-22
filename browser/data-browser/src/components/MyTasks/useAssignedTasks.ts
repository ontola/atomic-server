import { useToday } from '../../hooks/useToday';
import { frequency, periodEnd, taskDone } from '../../helpers/tasks/routines';
import { useState } from 'react';
import {
  commits,
  core,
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
        (scope === 'routines'
          ? !!frequency(r.get(taskSchema.properties.repeat))
          : isAssignedTo(r.get(taskSchema.properties.assignees), me)),
    );
  const today = useToday();
  const tasks = useTaskSearch(assigned, query).map(row =>
    taskFromResource(row, today),
  );

  return {
    tasks,
    pending,
    loadNotice: issues.length
      ? { issues, retry: retryMissing, busy: loading || retrying }
      : undefined,
  };
}

// An errored resource may not have its drive stamp yet. Route the read by
// the drive that returned the subject, and keep unhosted data local.
async function retryTask(store: Store, drive: string, subject: string) {
  if (store.isUnhostedDrive(drive) || store.isUnhostedSubject(subject)) {
    return store.getLocalResource(subject);
  }

  return store.fetchResourceFromServer(subject, { drive });
}

export function taskFromResource(r: Resource, today: string) {
  const props = taskSchema.properties;
  const repeat = frequency(r.get(props.repeat));
  const status = r.get(props.status);
  const completedAt = r.get(props.completedAt);
  const reset = repeat && !taskDone(completedAt, status, repeat, today);

  return {
    subject: r.subject,
    onboardingStep: onboardingTaskId(r.get(core.properties.localId)),
    due: repeat ? periodEnd(repeat, today) : r.get(props.dueDate),
    status: reset ? undefined : status,
    completedAt: reset ? undefined : completedAt,
    createdAt: r.get(commits.properties.createdAt) as number | undefined,
  };
}
