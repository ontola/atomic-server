import { describe, expect, it, vi } from 'vitest';
import {
  core,
  dataBrowser,
  taskSchema,
  type ChatLogEntry,
  type Store,
} from '@tomic/react';
import {
  assignEntry,
  commentTarget,
  entryOfTask,
  ENTRY_TASK,
  saveEntryTask,
  setDueDate,
  taskOfEntry,
} from './commentTask';

const PAGE = 'did:ad:page1';
const KEY = '19b0f3a8c00-0a1b2c3d';
const ID = `${PAGE}#${KEY}`;
const ANNA = 'did:ad:agent:anna';
const BERT = 'did:ad:agent:bert';

/** A resource with only what the helpers use. */
function fake(subject: string, values: Record<string, unknown> = {}) {
  const props = new Map(Object.entries(values));

  return {
    subject,
    error: undefined,
    get: (prop: string) => props.get(prop),
    set: vi.fn(async (prop: string, value: unknown) => {
      props.set(prop, value);
    }),
    save: vi.fn(async () => undefined),
  };
}

function world(entry: ChatLogEntry, task?: ReturnType<typeof fake>) {
  const entries = new Map([[KEY, entry]]);
  const page = {
    ...fake(PAGE, { [dataBrowser.properties.about]: 'did:ad:item' }),
    getChatLogEntry: (key: string) => entries.get(key),
    putChatLogEntry: vi.fn((key: string, value: ChatLogEntry) => {
      entries.set(key, value);
    }),
  };
  const created = fake('did:ad:task-new');
  const newResource = vi.fn(
    async ({ propVals }: { propVals: Record<string, unknown> }) => {
      for (const [p, v] of Object.entries(propVals)) await created.set(p, v);

      return created;
    },
  );
  const store = {
    getResource: vi.fn(async (subject: string) =>
      subject === PAGE ? page : task,
    ),
    newResource,
  } as unknown as Store;

  return { store, page, entries, created, newResource };
}

const entry: ChatLogEntry = { a: BERT, t: 'Check the numbers', c: 1 };

describe('comment tasks', () => {
  it('reads the task an entry points at, and the entry a task is about', () => {
    expect(taskOfEntry(entry)).toBeUndefined();
    expect(taskOfEntry({ ...entry, [ENTRY_TASK]: 'did:ad:t' })).toBe(
      'did:ad:t',
    );
    expect(taskOfEntry({ ...entry, [ENTRY_TASK]: 3 })).toBeUndefined();
    expect(entryOfTask(ID)).toBe(ID);
    // A resource `about` something else is not a comment's task.
    expect(entryOfTask('did:ad:item')).toBeUndefined();
    expect(entryOfTask(undefined)).toBeUndefined();
  });

  it('opens a comment on its item, and a chat message in its chat', () => {
    const comment = fake(PAGE, {
      [dataBrowser.properties.about]: 'did:ad:item',
      [core.properties.parent]: 'did:ad:comments',
    });
    expect(commentTarget(comment as never)).toEqual({
      subject: 'did:ad:item',
      comments: true,
    });
    const chat = fake(PAGE, { [core.properties.parent]: 'did:ad:room' });
    expect(commentTarget(chat as never)).toEqual({
      subject: 'did:ad:room',
      comments: false,
    });
  });

  it('makes the task on the first assignment, with the assignee in it, and links the entry', async () => {
    const { store, page, entries, created, newResource } = world(entry);
    const task = await assignEntry(store, ID, ANNA);

    expect(task).toBe(created);
    expect(newResource).toHaveBeenCalledWith({
      parent: PAGE,
      propVals: {
        [dataBrowser.properties.about]: ID,
        [taskSchema.properties.assignees]: [ANNA],
      },
    });
    // One commit for the task, then one for the entry's link.
    expect(created.save).toHaveBeenCalledTimes(1);
    expect(page.save).toHaveBeenCalledTimes(1);
    expect(entries.get(KEY)).toEqual({
      ...entry,
      [ENTRY_TASK]: 'did:ad:task-new',
    });
  });

  it('adds to the existing task, without touching the entry', async () => {
    const existing = fake('did:ad:task-old', {
      [taskSchema.properties.assignees]: [ANNA],
    });
    const { store, page, newResource } = world(
      { ...entry, [ENTRY_TASK]: existing.subject },
      existing,
    );

    await assignEntry(store, ID, BERT);
    expect(existing.get(taskSchema.properties.assignees)).toEqual([ANNA, BERT]);
    expect(newResource).not.toHaveBeenCalled();
    expect(page.putChatLogEntry).not.toHaveBeenCalled();

    // Assigning someone twice changes nothing.
    existing.save.mockClear();
    await assignEntry(store, ID, BERT);
    expect(existing.save).not.toHaveBeenCalled();
  });

  it('refuses what is not a loaded chat message', async () => {
    const { store } = world(entry);
    await expect(assignEntry(store, 'did:ad:item', ANNA)).rejects.toThrow();
    await expect(
      assignEntry(store, `${PAGE}#19b0f3a8c00-ffffffff`, ANNA),
    ).rejects.toThrow('not loaded');
  });

  it('saves the task of a comment sent as an assignment before the entry, and returns its link', async () => {
    const { store, created, newResource } = world(entry);
    const link = await saveEntryTask(store, {
      id: ID,
      pageIsNew: false,
      chatParent: 'did:ad:comments',
      assignees: [ANNA],
      dueDate: '2026-12-16',
    });

    expect(link).toEqual({ [ENTRY_TASK]: 'did:ad:task-new' });
    expect(created.save).toHaveBeenCalledTimes(1);
    expect(newResource).toHaveBeenCalledWith({
      parent: PAGE,
      propVals: {
        [dataBrowser.properties.about]: ID,
        [taskSchema.properties.assignees]: [ANNA],
        [taskSchema.properties.dueDate]: '2026-12-16',
      },
    });

    // A page that is not on the server yet can not be a parent: the chat is.
    newResource.mockClear();
    await saveEntryTask(store, {
      id: ID,
      pageIsNew: true,
      chatParent: 'did:ad:comments',
      assignees: [ANNA],
    });
    expect(newResource).toHaveBeenCalledWith({
      parent: 'did:ad:comments',
      propVals: {
        [dataBrowser.properties.about]: ID,
        [taskSchema.properties.assignees]: [ANNA],
      },
    });
  });

  it('sets and clears a due date', async () => {
    const task = { ...fake('did:ad:t'), remove: vi.fn() };
    await setDueDate(task as never, '2026-12-20');
    expect(task.get(taskSchema.properties.dueDate)).toBe('2026-12-20');
    await setDueDate(task as never, undefined);
    expect(task.remove).toHaveBeenCalledWith(taskSchema.properties.dueDate);
    expect(task.save).toHaveBeenCalledTimes(2);
  });
});
