import {
  core,
  dataBrowser,
  taskSchema,
  type ChatLogEntry,
  type Resource,
  type Store,
} from '@tomic/react';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';

/**
 * A comment (an entry of a ChatLog page) is not a resource, so it cannot carry
 * `task/v1/assignees` itself. Assigning one makes a small resource that stands
 * for it, a child of the page that is `about` the entry id, and the entry
 * remembers it under {@link ENTRY_TASK}. That resource is an ordinary task
 * (#2870): the Assign dialog, Mark done, My tasks and the server's `assigned`
 * notification all work on it unchanged. See `planning/tasks.md`.
 */
export const ENTRY_TASK = 'task';

/** The task resource an entry points at, if it was ever assigned. */
export function taskOfEntry(
  entry: ChatLogEntry | undefined,
): string | undefined {
  const task = entry?.[ENTRY_TASK];

  return typeof task === 'string' && task ? task : undefined;
}

/** The entry id a task resource stands for, when it stands for a comment. */
export function entryOfTask(about: unknown): string | undefined {
  return typeof about === 'string' && parseEntryId(about) ? about : undefined;
}

/**
 * Where a comment lives: the item it comments on (with the comments open),
 * or the chat it was said in.
 */
export function commentTarget(
  page: Pick<Resource, 'get'>,
): { subject: string; comments: boolean } | undefined {
  const about = page.get(dataBrowser.properties.about);

  if (typeof about === 'string' && about) {
    return { subject: about, comments: true };
  }

  const parent = page.get(core.properties.parent);

  return typeof parent === 'string' && parent
    ? { subject: parent, comments: false }
    : undefined;
}

/**
 * The task resource of entry `id`, made the first time someone is assigned:
 * with `assignee` in it from the start, so its one commit is the assignment
 * the server tells them about. An existing one gets `assignee` added.
 * Needs write rights on the page (the server lets only a writer change
 * someone else's entry).
 */
export async function assignEntry(
  store: Store,
  id: string,
  assignee: string,
): Promise<Resource> {
  const parsed = parseEntryId(id);

  if (!parsed) throw new Error(`${id} is not a chat message`);

  const page = await store.getResource(parsed.page);
  const entry = page.getChatLogEntry(parsed.key);

  if (!entry) throw new Error('This message is not loaded');

  const existing = taskOfEntry(entry);

  if (existing) {
    const task = await store.getResource(existing);

    if (!task.error) {
      await assignAgent(task, taskSchema.properties.assignees, assignee);

      return task;
    }
  }

  const task = await store.newResource({
    parent: page.subject,
    propVals: {
      [dataBrowser.properties.about]: id,
      [taskSchema.properties.assignees]: [assignee],
    },
  });
  await task.save();

  // Read again: the entry may have changed while the task was saved.
  const latest = page.getChatLogEntry(parsed.key) ?? entry;
  page.putChatLogEntry(parsed.key, { ...latest, [ENTRY_TASK]: task.subject });
  await page.save();

  return task;
}

export interface EntryAssignment {
  /** Agent subjects. */
  assignees: string[];
  /** `YYYY-MM-DD`. */
  dueDate?: string;
}

/**
 * Sending a comment as an assignment (`/assign @Michiel tomorrow …` in the
 * composer): the task of entry `id`, saved BEFORE the entry, and the field
 * that links the entry to it, so the entry, its mentions and its link are one
 * commit. The server's notifier then tells each assignee once, as
 * `assigned`, and not also as mentioned (`handle_mentions` in
 * `lib/src/notify.rs`). The task is a child of the page, or of the chat
 * (`chatParent`, same rights) while the page is not on the server yet.
 */
export async function saveEntryTask(
  store: Store,
  {
    id,
    pageIsNew,
    chatParent,
    assignees,
    dueDate,
  }: EntryAssignment & { id: string; pageIsNew: boolean; chatParent: string },
): Promise<Record<string, string>> {
  const parsed = parseEntryId(id);

  if (!parsed) throw new Error(`${id} is not a chat message`);

  const task = await store.newResource({
    parent: pageIsNew ? chatParent : parsed.page,
    propVals: {
      [dataBrowser.properties.about]: id,
      [taskSchema.properties.assignees]: assignees,
      ...(dueDate && { [taskSchema.properties.dueDate]: dueDate }),
    },
  });
  await task.save();

  return { [ENTRY_TASK]: task.subject };
}

/** Sets or clears (`undefined`) the due date of a task. */
export async function setDueDate(
  task: Resource,
  dueDate: string | undefined,
): Promise<void> {
  if (dueDate) {
    await task.set(taskSchema.properties.dueDate, dueDate);
  } else {
    task.remove(taskSchema.properties.dueDate);
  }

  await task.save();
}
