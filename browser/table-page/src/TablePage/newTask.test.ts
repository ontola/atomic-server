import { describe, expect, it, vi } from 'vitest';
import { taskSchema } from '@tomic/react';

vi.mock('@tomic/resource-ui/components/Tag/tagColours', () => ({
  tagColours: ['blue', 'red', 'green'],
}));

const { pickTaskTable } = await import('./newTask.js');
const { status, assignees, assignee } = taskSchema.properties;

describe('pickTaskTable', () => {
  it('prefers a task table that has Assignees', () => {
    expect(
      pickTaskTable([
        { table: 'plain', rowClass: 'a', properties: ['x'] },
        { table: 'legacy', rowClass: 'b', properties: [status, assignee] },
        { table: 'tasks', rowClass: 'c', properties: [status, assignees] },
      ])?.table,
    ).toBe('tasks');
  });

  it('takes a task table without Assignees when that is all there is', () => {
    expect(
      pickTaskTable([
        { table: 'plain', rowClass: 'a', properties: ['x'] },
        { table: 'legacy', rowClass: 'b', properties: [status, assignee] },
      ])?.table,
    ).toBe('legacy');
  });

  it('finds nothing in a drive without task tables', () => {
    expect(
      pickTaskTable([{ table: 'plain', rowClass: 'a', properties: [] }]),
    ).toBeUndefined();
  });
});
