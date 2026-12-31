import {
  canonicalizeScheme,
  currentRoutine,
  isSubtask,
  localDateKey,
  subtaskIsDone,
} from '@tomic/lib';
import {
  commits,
  core,
  taskSchema,
  type Resource,
  type Store,
} from '@tomic/react';

const loaded = (store: Store, subject: unknown) => {
  const found =
    typeof subject === 'string' && subject
      ? store.resources.get(store.normalizeSubject(subject))
      : undefined;

  return found && !found.loading && !found.error ? found : undefined;
};

/** The task `resource` is a subtask of, as far as the store has read it. An
 * unreadable parent leaves the subtask a task on its own. */
export function parentTask(
  store: Store,
  resource: Resource,
): Resource | undefined {
  const parent = loaded(store, resource.get(core.properties.parent));
  const [row] = parent?.getClasses() ?? [];
  const schema = loaded(store, row);

  return parent &&
    isSubtask(
      resource.getClasses(),
      [row],
      [
        ...(schema?.getSubjects(core.properties.requires) ?? []),
        ...(schema?.getSubjects(core.properties.recommends) ?? []),
      ],
      parent.get(taskSchema.properties.status),
    )
    ? parent
    : undefined;
}

/** Whether a task is done now, for the signed-in agent. */
export function isTaskDone(
  store: Store,
  resource: Resource,
  day = localDateKey(new Date()),
  me = store.getAgent()?.subject,
): boolean {
  const parent = parentTask(store, resource);

  return subtaskIsDone(
    resource,
    parent && currentRoutine(parent, day, me),
    day,
    me,
  );
}

/** Adds a subtask at the end: only a name, none of the table's defaults. */
export async function addSubtask(
  store: Store,
  parent: Resource,
  name: string,
): Promise<Resource> {
  const subtask = await store.newResource({
    parent: parent.subject,
    isA: parent.getClasses()[0],
    propVals: {
      [core.properties.name]: name,
      [commits.properties.createdAt]: Date.now(),
    },
  });
  await subtask.save();

  return subtask;
}

/** Loads the class a task shares with its loaded parent, which decides whether
 * it is a subtask. Nothing for a row of a table. */
export async function loadedRowClass(store: Store, resource: Resource) {
  const row = sharedClass(store, resource);
  if (row) await store.getResource(row).catch(() => undefined);
}

export function sharedClass(store: Store, resource: Resource) {
  const parent = loaded(store, resource.get(core.properties.parent));
  const [row] = parent?.getClasses() ?? [];

  return row &&
    resource
      .getClasses()
      .some(type => canonicalizeScheme(type) === canonicalizeScheme(row))
    ? row
    : undefined;
}
