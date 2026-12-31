import {
  isResourceDone,
  changeRoutineGoal,
  currentRoutine,
  defaultGoal,
  readRoutine,
  recordRoutineAction,
  recordSchedule,
  reopenRoutine,
  localDateKey,
  type Frequency,
  type RoutineAction,
  type RoutineGoal,
  type TaskWorkflow,
} from '@tomic/lib';
import { taskSchema, type Resource, type Store } from '@tomic/react';
import { applyTaskCompletion } from '@tomic/table-page/TablePage/taskCompletion';
import { isTaskDone, loadedRowClass } from './subtasks';
import { loadTaskWorkflow } from './workflow';

async function projectCompletion(
  resource: Resource,
  done: boolean,
  workflow?: TaskWorkflow,
) {
  if (workflow) {
    const isDoneColumn = [resource.get(workflow.status)]
      .flat()
      .includes(workflow.done);

    if (done && !isDoneColumn) {
      await resource.set(workflow.status, [workflow.done]);
    } else if (!done && isDoneColumn) {
      await resource.set(workflow.status, [workflow.todo]);
    }
  }

  await applyTaskCompletion(resource, done);
}

interface CompletionOptions {
  drive?: string;
  /** Start the row animation only after the parent is available. */
  onReady?: () => void;
}

type Edit =
  | RoutineAction
  | { kind: 'goal'; goal: RoutineGoal }
  | { kind: 'reopen' };

// Wuchale does not translate text inside a `throw` statement.
const signedOutError = () => new Error('Sign in before recording a check-in.');
const changedError = () =>
  new Error('The active schedule or account changed. Please try again.');

/** One local edit and one save. The task status is a compatibility projection
 * for shared chores. A personal goal never completes somebody else's task. */
export async function saveRoutineEdit(
  resource: Resource,
  store: Store,
  action: Edit,
  planId: string,
  options?: CompletionOptions,
) {
  const actor = store.getAgent()?.subject;
  if (!actor) throw signedOutError();
  const workflow = await loadTaskWorkflow(store, resource, options?.drive);
  const day = localDateKey(new Date());
  const before = currentRoutine(resource, day, actor);
  if (
    !before ||
    before.plan.id !== planId ||
    actor !== store.getAgent()?.subject
  )
    throw changedError();

  options?.onReady?.();
  if (action.kind === 'goal') changeRoutineGoal(resource, action.goal);
  else if (action.kind === 'reopen') reopenRoutine(resource, actor);
  else recordRoutineAction(resource, actor, action);

  const after = currentRoutine(resource, day, actor);

  if (after && (!after.plan.personal || action.kind === 'goal')) {
    if (after.completedAt)
      await resource.set(
        taskSchema.properties.completedAt,
        after.completedAt,
        false,
      );
    await projectCompletion(resource, after.done, workflow);
  }

  await resource.save();
}

/** One check counts once. For a quantity, checking the task confirms the
 * outstanding balance. Smaller increments can be logged separately. */
export async function setDone(
  resource: Resource,
  done: boolean,
  store: Store,
  options?: CompletionOptions,
): Promise<void> {
  const progress = currentRoutine(
    resource,
    localDateKey(new Date()),
    store.getAgent()?.subject,
  );

  if (progress) {
    if (progress.done === done) return;
    const { plan, amount } = progress;
    const action: Edit = done
      ? {
          kind: 'check',
          amount: plan.unit
            ? Number((plan.target - amount).toPrecision(12))
            : 1,
        }
      : { kind: 'reopen' };

    return saveRoutineEdit(resource, store, action, plan.id, options);
  }

  const workflow = await loadTaskWorkflow(store, resource, options?.drive);
  const { completedAt } = taskSchema.properties;
  const ticked = done && resource.get(completedAt) !== undefined;
  if (ticked) await loadedRowClass(store, resource);
  options?.onReady?.();
  // The tick of a subtask from an earlier round of its repeating parent is
  // still on it. It is open now, so this one needs its own time.
  if (ticked && !isTaskDone(store, resource))
    await resource.set(completedAt, Date.now(), false);
  await projectCompletion(resource, done, workflow);
  await resource.save();
}

/** Sets how a task repeats, and saves: every calendar period, with an optional
 * day in it, or an interval after the last time it was done. Switching between
 * the two starts a new plan that counts one check. */
export async function setRepeat(
  resource: Resource,
  rule: Frequency,
  date?: string,
  from?: 'last',
): Promise<void> {
  const { dueDate, repeat, repeatOn } = taskSchema.properties;
  const previous = resource.get(repeat);
  const next = [taskSchema.intervals[rule]];
  const { plan } = readRoutine(resource);

  if (plan?.from !== from) {
    const personal = !!plan?.personal;
    recordSchedule(resource, previous, next, {
      ...defaultGoal,
      personal,
      from,
    });
    await resource.set(repeat, next, false, undefined, false);
  } else if (plan?.rule !== rule) {
    await resource.set(repeat, next, false);
  }

  if (date) await resource.set(repeatOn, date, false);
  else if (resource.get(repeatOn)) resource.remove(repeatOn);
  // From now on the schedule says when it is due.
  if (resource.get(dueDate)) resource.remove(dueDate);
  await resource.save();
}

/**
 * Makes a repeating task an ordinary one, and saves. It stays as done or open
 * as it is now: when it is open, the check of an earlier period is cleared.
 */
export async function stopRepeating(
  resource: Resource,
  store: Store,
): Promise<void> {
  const { completedAt, status, repeat } = taskSchema.properties;
  const done = isResourceDone(
    resource.get(completedAt),
    resource.get(status),
    resource.get(repeat),
    undefined,
    readRoutine(resource).plan?.from,
  );
  resource.remove(repeat);

  if (done) await resource.save();
  else await setDone(resource, false, store);
}
