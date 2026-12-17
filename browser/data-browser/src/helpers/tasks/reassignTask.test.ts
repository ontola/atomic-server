import { expect, it, vi } from 'vitest';
import { Resource, Store, taskSchema } from '@tomic/react';
import { reassignTask } from './reassignTask';

const { assignees, completedAt } = taskSchema.properties;
const me = 'atomic:agent:me';
const other = 'atomic:agent:other';
const member = 'atomic:agent:member';

async function taskWith(agents: string[]) {
  const task = new Resource('https://example.com/task');
  task.setStore(
    new Store({ serverUrl: 'https://example.com', connect: false }),
  );
  await task.set(assignees, agents, false);
  await task.set(completedAt, 123, false);
  const save = vi.spyOn(task, 'save').mockResolvedValue('noop');

  return { task, save };
}

it('transfers only my assignment, preserving other owners and completion', async () => {
  const { task, save } = await taskWith(['did:ad:agent:me', other]);
  expect(await reassignTask(task, me, member)).toBe(true);
  expect(task.get(assignees)).toEqual([other, member]);
  expect(task.get(completedAt)).toBe(123);
  expect(save).toHaveBeenCalledOnce();
});

it('hands off to an existing co-assignee without adding a duplicate', async () => {
  const { task } = await taskWith([me, other, member]);
  await reassignTask(task, me, 'did:ad:agent:other');
  expect(task.get(assignees)).toEqual([other, member]);
});

it('does not edit a stale assignment or hand off to another spelling of me', async () => {
  const { task, save } = await taskWith([me, other]);
  expect(await reassignTask(task, me, 'did:ad:agent:me')).toBe(false);
  expect(await reassignTask(task, member, other)).toBe(false);
  expect(task.get(assignees)).toEqual([me, other]);
  expect(save).not.toHaveBeenCalled();
});
